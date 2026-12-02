/**
 * Export brut par l'API, de bout en bout : FFmpeg réel, transcription simulée, faux modèle
 * (aucun appel à Claude). Proposition acceptée seulement, son limité aux pistes autorisées,
 * vidéo copiée au format d'origine, téléchargement, réutilisation, original intact.
 */
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FakeModel } from '@acs/editorial';
import { probeMedia } from '@acs/media';
import {
  SCENARIO_DISCORD,
  SCENARIO_MIC,
  scenarioScript,
} from '../../../tests/helpers/claude-scenario';
import {
  createTalkVideo,
  FFMPEG,
  FFPROBE,
  ffmpegAvailable,
} from '../../../tests/helpers/media-fixtures';
import { buildApp } from './app';
import { loadConfig, ROOT_DIR, type AppConfig } from './config';
import { openDatabase, type Db } from './db';
import type { RecordingDto } from './recordings/repository';
import type { Services } from './services';

const FAKE_WORKER = fileURLToPath(
  new URL('../../../tests/helpers/fake-whisper-worker.mjs', import.meta.url),
);
const enabled = ffmpegAvailable();
let master: string;
let app: FastifyInstance;
let services: Services;
let db: Db;
let config: AppConfig;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');

async function setup() {
  const storage = await mkdtemp(path.join(tmpdir(), 'acs-raw-api-'));
  mkdirSync(path.join(storage, 'config'), { recursive: true });
  writeFileSync(
    path.join(storage, 'config', 'privacy.json'),
    JSON.stringify({ schemaVersion: 1, pseudonyms: [{ names: ['Théo'], label: 'Coéquipier 1' }] }),
  );
  config = loadConfig(
    {
      NODE_ENV: 'test',
      STORAGE_DIR: storage,
      FFMPEG_PATH: FFMPEG,
      FFPROBE_PATH: FFPROBE,
      WHISPER_WORKER_COMMAND: JSON.stringify([process.execPath, FAKE_WORKER]),
      ANALYSIS_PRIVACY_FILE: path.join(storage, 'config', 'privacy.json'),
    },
    ROOT_DIR,
  );
  db = openDatabase(':memory:');
  ({ app, services } = buildApp({ config, db, model: new FakeModel(scenarioScript) }));
  const video = path.join(storage, 'original.mkv');
  copyFileSync(master, video);
  return video;
}

const call = async (method: 'GET' | 'POST', url: string, payload?: Json) => {
  const res = await app.inject(payload === undefined ? { method, url } : { method, url, payload });
  return { status: res.statusCode, body: res.json() as Json };
};

async function clipProposal(video: string) {
  const rec = (await call('POST', '/api/recordings', { path: video })).body
    .recording as RecordingDto;
  await call('POST', `/api/recordings/${rec.id}/transcriptions`, {});
  await services.runner.idle();
  await call('POST', `/api/recordings/${rec.id}/analyses`, {
    mode: 'claude',
    acceptBudgetUsd: config.analysis.maxCostUsd,
    review: false,
  });
  await services.runner.idle();
  const l = await call('GET', `/api/recordings/${rec.id}/proposals`);
  return { rec, clip: l.body.items.find((i: Json) => i.proposal.tier === 'clip').proposal };
}
const decide = (pid: string, decision: string) =>
  call('POST', `/api/proposals/${pid}/decision`, { requestId: randomUUID(), decision });
const declareMic = (recId: string) =>
  call('POST', `/api/recordings/${recId}/export-audio`, {
    requestId: randomUUID(),
    kind: 'declaration',
    subject: 'mic_composition',
    payload: { creatorVoice: 'present', otherVoices: 'absent' },
  });

describe.skipIf(!enabled)('Export brut (API, FFmpeg réel, aucun appel Claude)', () => {
  beforeAll(() => {
    master = createTalkVideo(mkdtempSync(path.join(tmpdir(), 'acs-raw-video-')), 180);
    process.env.FAKE_WHISPER_SCENARIO = JSON.stringify({
      language: 'fr',
      tracks: { '0': SCENARIO_MIC, '1': SCENARIO_DISCORD },
    });
  }, 120_000);

  afterEach(async () => {
    await app?.close();
    db?.close();
  });

  it('proposition acceptée seulement ; sans piste autorisée : refus explicite', async () => {
    const video = await setup();
    const { rec, clip } = await clipProposal(video);
    let r = await call('POST', `/api/proposals/${clip.id}/raw-export`, {});
    expect(r.body.error.code).toBe('PROPOSAL_NOT_ACCEPTED');
    await decide(clip.id, 'accepted');
    r = await call('POST', `/api/proposals/${clip.id}/raw-export`, {});
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('EXPORT_CONSENT_REQUIRED');
    expect((await declareMic(rec.id)).status).toBe(200);
    expect(
      (await call('POST', `/api/proposals/${clip.id}/raw-export`, { marginBeforeMs: -1 })).status,
    ).toBe(400);
  });

  it('MP4 au format d’origine (vidéo copiée), une piste son (micro seul : Discord sans accord exclu), téléchargeable, réutilisé ; original intact', async () => {
    const video = await setup();
    const before = sha(video);
    const { rec, clip } = await clipProposal(video);
    await decide(clip.id, 'accepted');
    await declareMic(rec.id);
    const r = await call('POST', `/api/proposals/${clip.id}/raw-export`, {
      marginBeforeMs: 2000,
      marginAfterMs: 1000,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    await services.runner.idle();
    const list = (await call('GET', `/api/proposals/${clip.id}/raw-exports`)).body.exports;
    expect(list).toHaveLength(1);
    const e = list[0];
    expect(e.status, JSON.stringify(e.error)).toBe('succeeded');
    expect(e.startMs).toBe(Math.max(0, clip.srcStartMs - 2000));
    expect(e.endMs).toBe(clip.srcEndMs + 1000);
    expect(e.result).toMatchObject({
      audioIndexes: [0],
      videoCodec: 'h264',
      width: 160,
      height: 90,
    });
    expect(e.result.actualStartMs).toBeLessThanOrEqual(e.startMs);
    expect(e.result.fileName).toMatch(/^\d{4}-\d{2}-\d{2}_[a-z0-9-]+_[a-f0-9]{8}\.mp4$/u);
    expect(JSON.stringify(e)).not.toContain(config.paths.storage);

    const dl = await app.inject({ method: 'GET', url: e.downloadUrl });
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-type']).toBe('video/mp4');
    expect(String(dl.headers['content-disposition'])).toContain(e.result.fileName);
    expect(dl.rawPayload.length).toBe(e.result.sizeBytes);
    expect(createHash('sha256').update(dl.rawPayload).digest('hex')).toBe(e.result.sha256);
    const saved = path.join(config.paths.exports, 'brut', e.result.fileName);
    const info = await probeMedia(FFPROBE, saved);
    expect(info.audioTracks).toHaveLength(1);
    expect(info.video).toMatchObject({ width: 160, height: 90 });

    // Même demande : réutilisée, aucun nouveau traitement.
    const again = await call('POST', `/api/proposals/${clip.id}/raw-export`, {
      marginBeforeMs: 2000,
      marginAfterMs: 1000,
    });
    expect(again).toMatchObject({ status: 200, body: { reused: true } });
    expect((await call('GET', `/api/proposals/${clip.id}/raw-exports`)).body.exports).toHaveLength(
      1,
    );
    expect(sha(video)).toBe(before);
  });

  it('téléchargement : identifiant inconnu ou export non terminé refusés', async () => {
    await setup();
    expect(
      (await app.inject({ method: 'GET', url: `/api/raw-exports/${randomUUID()}/download` }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: '/api/raw-exports/pas-un-uuid/download' }))
        .statusCode,
    ).toBe(400);
  });
});
