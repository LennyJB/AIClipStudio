import { copyFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createFixtures,
  ffmpegAvailable,
  FFMPEG,
  FFPROBE,
  type Fixtures,
} from '../../../tests/helpers/media-fixtures';
import { buildApp } from './app';
import { loadConfig } from './config';
import { openDatabase, type Db } from './db';
import type { FilePicker } from './recordings/file-picker';
import type { RecordingDto } from './recordings/repository';

const enabled = ffmpegAvailable();
let fx: Fixtures;
let app: FastifyInstance;
let db: Db;

/** Faux explorateur : renvoie les chemins prévus, compte les ouvertures. */
function fakePicker(
  paths: string[],
  available = true,
): FilePicker & { opened: number; purposes: string[] } {
  return {
    available,
    opened: 0,
    purposes: [],
    async pickVideos(purpose = 'recordings') {
      this.opened += 1;
      this.purposes.push(purpose);
      return paths;
    },
  };
}

async function setup(picker: FilePicker) {
  const storage = await mkdtemp(path.join(tmpdir(), 'acs-pick-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    STORAGE_DIR: storage,
    FFMPEG_PATH: FFMPEG,
    FFPROBE_PATH: FFPROBE,
  });
  db = openDatabase(':memory:');
  ({ app } = buildApp({ config, db, filePicker: picker }));
}

/** En-têtes envoyés par l'interface locale (via le proxy Vite). */
const UI = {
  host: '127.0.0.1:5173',
  origin: 'http://127.0.0.1:5173',
  'sec-fetch-site': 'same-origin',
  'content-type': 'application/json',
};

const pick = (headers: Record<string, string> = UI) =>
  app.inject({ method: 'POST', url: '/api/recordings/pick-files', headers, payload: '{}' });

describe.skipIf(!enabled)('Import par l’explorateur natif', () => {
  beforeAll(() => {
    fx = createFixtures();
  }, 120_000);

  afterEach(async () => {
    await app?.close();
    db?.close();
  });

  it('renvoie les vidéos choisies (sans rien importer) et écarte les formats non pris en charge', async () => {
    const picker = fakePicker([fx.obsMkv, fx.obsMkv, 'C:\\notes\\liste.txt', 'relatif.mkv']);
    await setup(picker);
    const res = await pick();
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      cancelled: boolean;
      files: { path: string; fileName: string }[];
      rejected: { fileName: string; reason: string }[];
    }>();
    expect(body.cancelled).toBe(false);
    expect(body.files).toEqual([{ path: fx.obsMkv, fileName: path.basename(fx.obsMkv) }]);
    expect(body.rejected.map((r) => r.fileName)).toEqual(['liste.txt', 'relatif.mkv']);
    expect(body.rejected[0]!.reason).toContain('format non pris en charge');
    expect(picker.opened).toBe(1);
    // Rien n'est importé tant que l'interface ne le demande pas.
    expect(db.prepare('SELECT count(*) AS n FROM recordings').get()).toEqual({ n: 0 });
  });

  it('références vidéo : fenêtre MP4/MOV pour les montages, tous formats pour le brut d’une paire', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'acs-pick-ref-'));
    const mp4 = path.join(dir, 'montage.mp4');
    const picker = fakePicker([mp4, fx.obsMkv]);
    await setup(picker);
    const pickRef = (payload: string, headers: Record<string, string> = UI) =>
      app.inject({ method: 'POST', url: '/api/style-references/pick-files', headers, payload });
    const edited = (await pickRef('{"purpose":"edited"}')).json<{
      files: { fileName: string }[];
      rejected: { fileName: string }[];
    }>();
    expect(edited.files.map((f) => f.fileName)).toEqual(['montage.mp4']);
    expect(edited.rejected.map((f) => f.fileName)).toEqual([path.basename(fx.obsMkv)]);
    const rawPick = (await pickRef('{"purpose":"raw"}')).json<{ files: unknown[] }>();
    expect(rawPick.files).toHaveLength(2);
    expect(picker.purposes).toEqual(['references', 'recordings']);
    // Mêmes protections que l'import d'enregistrements ; rien n'est importé.
    expect((await pickRef('{}', { ...UI, 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    expect((await pickRef('{"purpose":"autre"}')).statusCode).toBe(400);
    expect(picker.opened).toBe(2);
    expect(db.prepare('SELECT count(*) AS n FROM style_references').get()).toEqual({ n: 0 });
  });

  it('fenêtre fermée sans choix : « cancelled »', async () => {
    await setup(fakePicker([]));
    expect((await pick()).json()).toEqual({ cancelled: true, files: [], rejected: [] });
  });

  it('une page web étrangère ne peut pas ouvrir l’explorateur sur le bureau', async () => {
    const picker = fakePicker([fx.obsMkv]);
    await setup(picker);
    const attempts: Record<string, string>[] = [
      { ...UI, origin: 'https://site-malveillant.example' },
      { ...UI, 'sec-fetch-site': 'cross-site' },
      { ...UI, host: 'attaquant.example:5173' },
      { ...UI, 'content-type': 'text/plain' },
      (({ origin: _o, ...rest }) => rest)(UI),
    ];
    for (const headers of attempts) {
      expect((await pick(headers)).statusCode).toBe(403);
    }
    expect(picker.opened).toBe(0);
  });

  it('hors Windows : refus explicite, aucune fenêtre', async () => {
    const { WindowsFilePicker } = await import('./recordings/file-picker');
    const real = new WindowsFilePicker();
    if (real.available) return; // vérifié sous Linux et macOS (CI)
    await setup(real);
    const res = await pick();
    expect(res.statusCode).toBe(503);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('TOOL_MISSING');
  });

  it('imports simultanés du même fichier, ou d’une copie : un seul enregistrement', async () => {
    await setup(fakePicker([]));
    const dir = await mkdtemp(path.join(tmpdir(), 'acs-copy-'));
    const copy = path.join(dir, 'copie.mkv');
    copyFileSync(fx.obsMkv, copy);
    const post = (p: string) =>
      app.inject({ method: 'POST', url: '/api/recordings', payload: { path: p } });
    const results = await Promise.all([post(fx.obsMkv), post(fx.obsMkv), post(copy)]);
    for (const r of results) expect([200, 201]).toContain(r.statusCode);
    const bodies = results.map((r) => r.json<{ recording: RecordingDto; created: boolean }>());
    expect(new Set(bodies.map((b) => b.recording.id)).size).toBe(1);
    expect(bodies.filter((b) => b.created)).toHaveLength(1);
    expect(db.prepare('SELECT count(*) AS n FROM recordings').get()).toEqual({ n: 1 });
  });

  it('chaque enregistrement indique l’emplacement de son original (disque local ici)', async () => {
    await setup(fakePicker([]));
    const imported = await app.inject({
      method: 'POST',
      url: '/api/recordings',
      payload: { path: fx.obsMkv },
    });
    expect(
      imported.json<{ recording: { sourceLocation: unknown } }>().recording.sourceLocation,
    ).toEqual({ kind: 'local', provider: null });
    const list = (await app.inject({ method: 'GET', url: '/api/recordings' })).json<{
      recordings: { sourceLocation: unknown }[];
    }>();
    expect(list.recordings[0]!.sourceLocation).toEqual({ kind: 'local', provider: null });
  });
});
