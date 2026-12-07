/**
 * Modèle de reconnaissance d'image : installation (consentement exact, empreintes vérifiées,
 * aucun fichier partiel conservé), suppression, routes réservées à l'interface locale, et
 * analyse via un FAUX worker (aucun modèle réel, aucun accès à Internet : serveur HTTP local).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import { openDatabase } from '../db';
import type { Services } from '../services';
import { CLIP_MODEL, totalBytes, type VisionModelManifest } from './model';
import type { VisionModelStatus } from './service';

const ORIGIN = 'http://127.0.0.1:5173';
const HOST = '127.0.0.1:5173';
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const FILES = {
  'vision_model.onnx': Buffer.from('faux encodeur image'.repeat(500)),
  'text_model.onnx': Buffer.from('faux encodeur texte'.repeat(300)),
  'tokenizer.json': Buffer.from('{"faux":true}'),
};
const MANIFEST: VisionModelManifest = {
  ...CLIP_MODEL,
  files: CLIP_MODEL.files.map((f) => {
    const body = FILES[f.name as keyof typeof FILES];
    return { ...f, size: body.length, sha256: sha(body) };
  }),
};

let server: Server;
let baseUrl: string;
let served: Record<string, Buffer>;
let requests: string[];
let app: FastifyInstance;
let services: Services;
let modelDir: string;

function start(manifest: VisionModelManifest = MANIFEST, env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'acs-vision-'));
  modelDir = path.join(root, 'models', 'clip');
  const config = loadConfig(
    {
      NODE_ENV: 'test',
      STORAGE_DIR: path.join(root, 'storage'),
      CONTENT_VISION_MODEL_DIR: modelDir,
      CONTENT_VISION_DOWNLOAD_BASE_URL: baseUrl,
      ...env,
    },
    root,
  );
  ({ app, services } = buildApp({
    config,
    db: openDatabase(':memory:'),
    visionManifest: manifest,
  }));
  return services.vision;
}

const call = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown, headers = {}) =>
  app.inject({
    method,
    url,
    headers: {
      host: HOST,
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
    remoteAddress: '127.0.0.1',
  });

beforeEach(async () => {
  served = { ...FILES };
  requests = [];
  server = createServer((req, res) => {
    requests.push(req.url ?? '');
    const name = (req.url ?? '').split('/').pop()!;
    const body = served[name];
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-length': body.length }).end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await app?.close();
  await new Promise((r) => server.close(r));
});

describe('modèle de reconnaissance d’image : installation', () => {
  it('rien n’est téléchargé sans l’accord exact du créateur ; état « absent »', async () => {
    const svc = start();
    expect((await svc.status()).state).toBe('absent');
    await expect(svc.requestInstall({})).rejects.toThrow();
    await expect(svc.requestInstall({ acceptDownloadBytes: 1 })).rejects.toThrow(/Confirmez/u);
    await services.runner.idle();
    expect(requests).toEqual([]);
    expect(existsSync(modelDir)).toBe(false);
  });

  it('téléchargement d’une révision figée, empreintes vérifiées, puis « installé » ; relancer ne retélécharge rien', async () => {
    const svc = start();
    const total = totalBytes(MANIFEST);
    const s = await svc.requestInstall({ acceptDownloadBytes: total });
    expect(s.job?.type).toBe('install_vision_model');
    await services.runner.idle();
    const after = await svc.status();
    expect(after.state).toBe('installed');
    expect(after.installedAt).toBeTruthy();
    expect(requests).toEqual(
      MANIFEST.files.map((f) => `/${MANIFEST.repo}/resolve/${MANIFEST.revision}/${f.path}`),
    );
    expect(readdirSync(modelDir).sort()).toEqual(
      ['installed.json', 'text_model.onnx', 'tokenizer.json', 'vision_model.onnx'].sort(),
    );
    expect(await svc.identity()).toMatch(/^[0-9a-f]+$/u);

    requests = [];
    expect((await svc.requestInstall({ acceptDownloadBytes: total })).state).toBe('installed');
    await services.runner.idle();
    expect(requests).toEqual([]);
  });

  it('fichier différent de la révision attendue : refusé, rien de partiel conservé, erreur affichée', async () => {
    served['text_model.onnx'] = Buffer.from('fichier modifié sur le serveur'.repeat(190));
    const svc = start();
    await svc.requestInstall({ acceptDownloadBytes: totalBytes(MANIFEST) });
    await services.runner.idle();
    const s = await svc.status();
    expect(s.state).toBe('absent');
    expect(s.lastError).toMatch(/text_model\.onnx/u);
    expect(readdirSync(modelDir).filter((f) => f.endsWith('.part'))).toEqual([]);
    expect(existsSync(path.join(modelDir, 'installed.json'))).toBe(false);
    expect(await svc.identity()).toBeNull();
  });

  it('fichier modifié après l’installation (taille) : plus considéré comme installé', async () => {
    const svc = start();
    await svc.requestInstall({ acceptDownloadBytes: totalBytes(MANIFEST) });
    await services.runner.idle();
    writeFileSync(path.join(modelDir, 'tokenizer.json'), 'abîmé');
    expect((await svc.status()).state).toBe('absent');
  });

  it('suppression : fichiers du modèle retirés', async () => {
    const svc = start();
    await svc.requestInstall({ acceptDownloadBytes: totalBytes(MANIFEST) });
    await services.runner.idle();
    expect((await svc.remove()).state).toBe('absent');
    expect(readdirSync(modelDir)).toEqual([]);
  });
});

describe('routes du modèle', () => {
  it('état lisible ; installation et suppression réservées à l’interface locale', async () => {
    start();
    const st = await call('GET', '/api/vision-model');
    expect(st.statusCode).toBe(200);
    expect(st.json<VisionModelStatus>()).toMatchObject({
      state: 'absent',
      model: { license: 'MIT', totalBytes: totalBytes(MANIFEST) },
    });
    const accept = { acceptDownloadBytes: totalBytes(MANIFEST) };
    // Autre origine, ou formulaire non JSON : refusés, rien n'est lancé.
    expect(
      (await call('POST', '/api/vision-model/install', accept, { origin: 'https://exemple.com' }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/vision-model/install',
          headers: { host: HOST, origin: ORIGIN, 'content-type': 'text/plain' },
          payload: JSON.stringify(accept),
          remoteAddress: '127.0.0.1',
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await call('DELETE', '/api/vision-model', {}, { 'sec-fetch-site': 'cross-site' }))
        .statusCode,
    ).toBe(403);
    await services.runner.idle();
    expect(requests).toEqual([]);

    const ok = await call('POST', '/api/vision-model/install', accept);
    expect(ok.statusCode).toBe(202);
    await services.runner.idle();
    expect((await call('GET', '/api/vision-model')).json<VisionModelStatus>().state).toBe(
      'installed',
    );
    expect((await call('DELETE', '/api/vision-model', {})).json<VisionModelStatus>().state).toBe(
      'absent',
    );
  });
});

describe('analyse des images (faux worker)', () => {
  function fakeWorker(lines: (object | string)[], exitCode = 0) {
    const dir = mkdtempSync(path.join(tmpdir(), 'acs-vision-worker-'));
    const file = path.join(dir, 'fake-vision.mjs');
    writeFileSync(
      file,
      `const req = JSON.parse(process.argv[2]);
if (!req.ffmpegArgs.includes('-skip_frame') || req.prompts.length < 5) process.exit(3);
for (const l of ${JSON.stringify(lines)}) console.log(JSON.stringify(l));
process.exit(${exitCode});`,
    );
    return JSON.stringify([process.execPath, file]);
  }

  async function installed(env: NodeJS.ProcessEnv) {
    const svc = start(MANIFEST, env);
    await svc.requestInstall({ acceptDownloadBytes: totalBytes(MANIFEST) });
    await services.runner.idle();
    return svc;
  }

  it('probabilités par image et progression d’après les instants', async () => {
    const svc = await installed({
      CONTENT_VISION_WORKER_COMMAND: fakeWorker([
        { type: 'frame', tMs: 0, probs: { gaming: 0.9, none: 0.1 } },
        { type: 'progress', tMs: 0 },
        { type: 'frame', tMs: 20_000, probs: { gaming: 0.8, none: 0.2 } },
        { type: 'progress', tMs: 20_000 },
        'ligne de journal ignorée',
        { type: 'done', frames: 2, provider: 'CPUExecutionProvider' },
      ]),
    });
    const progress: number[] = [];
    const r = await svc.classify('C:/source.mkv', 40_000, {
      signal: new AbortController().signal,
      onProgress: (p) => progress.push(p),
    });
    expect(r.provider).toBe('CPUExecutionProvider');
    expect(r.samples).toEqual([
      { tMs: 0, probs: { gaming: 0.9, none: 0.1 } },
      { tMs: 20_000, probs: { gaming: 0.8, none: 0.2 } },
    ]);
    expect(progress).toEqual([0, 0.5]);
  });

  it('erreur du worker transmise ; modèle absent : refus explicite', async () => {
    const svc = await installed({
      CONTENT_VISION_WORKER_COMMAND: fakeWorker([{ type: 'error', message: 'onnx illisible' }], 1),
    });
    await expect(
      svc.classify('C:/source.mkv', 1000, { signal: new AbortController().signal }),
    ).rejects.toThrow(/onnx illisible/u);
    await svc.remove();
    await expect(
      svc.classify('C:/source.mkv', 1000, { signal: new AbortController().signal }),
    ).rejects.toThrow(/non installé/u);
  });
});
