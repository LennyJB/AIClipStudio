/**
 * Téléversement d'une GROSSE vidéo de référence par un vrai serveur HTTP (pas d'injection) :
 * le fichier est lu en flux par le client et écrit en flux par le serveur. La mémoire du
 * processus ne doit pas grandir avec la taille du fichier, et un envoi interrompu ne laisse
 * aucun fichier ni aucune fiche.
 *
 * Taille par défaut : 512 Mo (CI). `ACS_LARGE_UPLOAD_MB` permet de vérifier plus gros en local.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeModel } from '@acs/editorial';
import { fingerprintFile } from '@acs/media';
import { scenarioScript } from '../../../tests/helpers/claude-scenario';
import { FFMPEG, FFPROBE, ffmpegAvailable } from '../../../tests/helpers/media-fixtures';
import { buildApp } from './app';
import { loadConfig, ROOT_DIR, type AppConfig } from './config';
import { openDatabase } from './db';

const SIZE_MB = Number(process.env.ACS_LARGE_UPLOAD_MB ?? 512);
const SIZE = SIZE_MB * 1024 * 1024;
const MEMORY_BUDGET = 128 * 1024 * 1024;

let storage: string;
let big: string;
let app: FastifyInstance;
let config: AppConfig;
let port: number;

function managedFiles(): string[] {
  const root = path.join(config.paths.storage, 'style-references');
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else out.push(path.join(d, e.name));
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Envoie `file` en flux ; `abortAfter` : coupe la connexion après ce nombre d'octets. */
function send(file: string, abortAfter?: number) {
  type Res = { status: number; body: Json } | 'aborted';
  return new Promise<Res>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: `/api/style-references/upload?name=${encodeURIComponent('live-monte.mp4')}`,
      headers: {
        host: '127.0.0.1:5173',
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/octet-stream',
        'content-length': String(statSync(file).size),
      },
    });
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        }),
      );
    });
    req.on('error', (err) => (abortAfter !== undefined ? resolve('aborted') : reject(err)));
    const stream = createReadStream(file, { highWaterMark: 1024 * 1024 });
    let sent = 0;
    stream.on('data', (chunk: Buffer | string) => {
      sent += chunk.length;
      if (abortAfter !== undefined && sent > abortAfter) {
        stream.destroy();
        req.destroy();
        resolve('aborted');
      }
    });
    stream.pipe(req);
  });
}

describe.runIf(ffmpegAvailable())(
  `téléversement d'une grosse vidéo de référence (${SIZE_MB} Mo, vrai serveur HTTP)`,
  () => {
    beforeAll(async () => {
      storage = await mkdtemp(path.join(tmpdir(), 'acs-style-large-'));
      mkdirSync(path.join(storage, 'config'), { recursive: true });
      writeFileSync(
        path.join(storage, 'config', 'privacy.json'),
        JSON.stringify({ schemaVersion: 1, pseudonyms: [] }),
      );
      config = loadConfig(
        {
          NODE_ENV: 'test',
          STORAGE_DIR: storage,
          FFMPEG_PATH: FFMPEG,
          FFPROBE_PATH: FFPROBE,
          ANALYSIS_PRIVACY_FILE: path.join(storage, 'config', 'privacy.json'),
        },
        ROOT_DIR,
      );
      ({ app } = buildApp({
        config,
        db: openDatabase(':memory:'),
        model: new FakeModel(scenarioScript),
      }));
      await app.listen({ host: '127.0.0.1', port: 0 });
      port = (app.server.address() as AddressInfo).port;
      // Vidéo valide (index en tête) prolongée jusqu'à la taille voulue : la sonde la lit
      // toujours, et le fichier pèse réellement SIZE octets à transmettre.
      const src = path.join(await mkdtemp(path.join(tmpdir(), 'acs-style-large-src-')), 'big.mp4');
      execFileSync(FFMPEG, [
        ...['-v', 'error', '-nostdin', '-y'],
        ...['-f', 'lavfi', '-i', 'color=c=red:s=180x320:r=30:d=3'],
        ...['-f', 'lavfi', '-i', 'sine=d=3', '-shortest'],
        ...['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-movflags', '+faststart'],
        src,
      ]);
      truncateSync(src, SIZE);
      big = src;
    }, 60_000);

    afterAll(async () => {
      await app?.close();
      if (storage) rmSync(storage, { recursive: true, force: true });
      if (big) rmSync(path.dirname(big), { recursive: true, force: true });
    });

    it('envoi interrompu : aucun fichier ni fiche ne reste', async () => {
      expect(await send(big, 64 * 1024 * 1024)).toBe('aborted');
      // Le serveur détecte la coupure et supprime le fichier partiel.
      const deadline = Date.now() + 10_000;
      while (managedFiles().length && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(managedFiles()).toEqual([]);
      const list = await app.inject({ method: 'GET', url: '/api/style-references' });
      expect(list.json().references).toEqual([]);
    }, 60_000);

    it('reçu en flux : copie complète et identique, mémoire stable, original intact', async () => {
      const before = await fingerprintFile(big);
      global.gc?.();
      const base = process.memoryUsage().rss;
      let peak = base;
      const timer = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().rss);
      }, 20);
      const started = Date.now();
      const r = await send(big);
      clearInterval(timer);
      const seconds = (Date.now() - started) / 1000;
      if (r === 'aborted') throw new Error('envoi interrompu');
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.reference).toMatchObject({
        storage: 'managed',
        sizeBytes: SIZE,
        fileName: 'live-monte.mp4',
        width: 180,
        height: 320,
      });
      const files = managedFiles();
      expect(files).toHaveLength(1);
      expect(statSync(files[0]!).size).toBe(SIZE);
      // Copie identique : empreinte complète des deux fichiers (lus en flux).
      const full = (f: string) =>
        new Promise<string>((resolve, reject) => {
          const h = createHash('sha256');
          createReadStream(f)
            .on('data', (c) => h.update(c))
            .on('end', () => resolve(h.digest('hex')))
            .on('error', reject);
        });
      expect(await full(files[0]!)).toBe(await full(big));
      expect(await fingerprintFile(big)).toEqual(before);
      const growth = peak - base;
      console.warn(
        `Téléversement ${SIZE_MB} Mo : ${seconds.toFixed(1)} s, mémoire +${Math.round(growth / 1024 / 1024)} Mo au plus`,
      );
      expect(growth).toBeLessThan(MEMORY_BUDGET);
    }, 300_000);
  },
);
