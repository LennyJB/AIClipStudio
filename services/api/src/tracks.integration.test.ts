import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import type { RecordingDto } from './recordings/repository';
import type { TrackOverview } from './recordings/tracks-overview';
import type { Services } from './services';

const FAKE_WORKER = fileURLToPath(
  new URL('../../../tests/helpers/fake-whisper-worker.mjs', import.meta.url),
);
const enabled = ffmpegAvailable();
let fx: Fixtures;
let app: FastifyInstance;
let services: Services;
let db: Db;
let config: ReturnType<typeof loadConfig>;

async function setup() {
  const storage = await mkdtemp(path.join(tmpdir(), 'acs-tracks-'));
  config = loadConfig({
    NODE_ENV: 'test',
    STORAGE_DIR: storage,
    FFMPEG_PATH: FFMPEG,
    FFPROBE_PATH: FFPROBE,
    WHISPER_WORKER_COMMAND: JSON.stringify([process.execPath, FAKE_WORKER]),
  });
  db = openDatabase(':memory:');
  ({ app, services } = buildApp({ config, db }));
}

const importFile = async (file: string) =>
  (await app.inject({ method: 'POST', url: '/api/recordings', payload: { path: file } })).json<{
    recording: RecordingDto;
  }>().recording;

const overview = async (id: string) =>
  (await app.inject({ method: 'GET', url: `/api/recordings/${id}/tracks` })).json<{
    tracks: TrackOverview[];
    toTranscribe: number[];
    unconfirmed: number[];
  }>();

const setRoles = (id: string, roles: string[]) =>
  app.inject({ method: 'PATCH', url: `/api/recordings/${id}/tracks`, payload: { roles } });

describe.skipIf(!enabled)('Pistes audio : vérification et correction des rôles', () => {
  beforeAll(() => {
    fx = createFixtures();
  }, 120_000);

  afterEach(async () => {
    await app?.close();
    db?.close();
    delete process.env.FAKE_WHISPER_SCENARIO;
  });

  it('écoute d’une piste précise (pas seulement « Tout »), extrait local de 30 s au plus', async () => {
    await setup();
    const rec = await importFile(fx.obsMkv);
    const url = `/api/recordings/${rec.id}/tracks/2/preview`;
    // Pas encore préparé : lecture refusée.
    expect((await app.inject({ method: 'GET', url: `${url}?startMs=0` })).statusCode).toBe(409);
    const first = await app.inject({ method: 'POST', url, payload: { startMs: 0 } });
    expect([200, 202]).toContain(first.statusCode);
    await services.runner.idle();
    const ready = await app.inject({ method: 'POST', url, payload: { startMs: 0 } });
    expect(ready.statusCode).toBe(200);
    const body = ready.json<{ status: string; startMs: number; endMs: number }>();
    expect(body.status).toBe('ready');
    expect(body.endMs - body.startMs).toBeLessThanOrEqual(30_000);
    const wav = await app.inject({ method: 'GET', url: `${url}?startMs=0` });
    expect(wav.statusCode).toBe(200);
    expect(wav.headers['content-type']).toBe('audio/wav');
    expect(wav.rawPayload.subarray(0, 4).toString()).toBe('RIFF');
    // L'extrait vient bien de la piste demandée (pas du mix).
    const derivative = db
      .prepare(`SELECT audio_index FROM media_derivatives WHERE kind = 'audio_stem'`)
      .all();
    expect(derivative).toEqual([{ audio_index: 2 }]);
  });

  it('piste inexistante ou paramètres invalides : refus', async () => {
    await setup();
    const rec = await importFile(fx.obsMkv);
    const bad = await app.inject({
      method: 'POST',
      url: `/api/recordings/${rec.id}/tracks/9/preview`,
      payload: { startMs: 0 },
    });
    expect(bad.statusCode).toBe(404);
    const neg = await app.inject({
      method: 'POST',
      url: `/api/recordings/${rec.id}/tracks/1/preview`,
      payload: { startMs: -5 },
    });
    expect(neg.statusCode).toBe(400);
  });

  it('corriger un rôle après transcription : rien n’est perdu, seule la voix manquante reste à faire', async () => {
    process.env.FAKE_WHISPER_SCENARIO = JSON.stringify({
      tracks: { '1': [{ startMs: 500, endMs: 1_500, text: 'micro' }] },
    });
    await setup();
    const rec = await importFile(fx.obsMkv);
    // Mauvaise association : la piste Discord (3) déclarée comme « Jeu » → seule la 2 est transcrite.
    expect((await setRoles(rec.id, ['mix', 'mic', 'game'])).statusCode).toBe(200);
    let o = await overview(rec.id);
    expect(o.unconfirmed).toEqual([]);
    expect(o.tracks.map((t) => [t.role, t.confirmed, t.usedForTranscription])).toEqual([
      ['mix', true, false],
      ['mic', true, true],
      ['game', true, false],
    ]);
    await app.inject({
      method: 'POST',
      url: `/api/recordings/${rec.id}/transcriptions`,
      payload: {},
    });
    await services.runner.idle();
    o = await overview(rec.id);
    expect(o.toTranscribe).toEqual([]);
    const micRun = o.tracks[1]!.transcription!;
    expect(micRun.status).toBe('completed');

    // Correction : la piste 3 est Discord. La transcription du micro reste valable.
    await setRoles(rec.id, ['mix', 'mic', 'discord']);
    o = await overview(rec.id);
    expect(o.tracks[1]!.transcription!.id).toBe(micRun.id);
    expect(o.toTranscribe).toEqual([2]);
    await app.inject({
      method: 'POST',
      url: `/api/recordings/${rec.id}/transcriptions`,
      payload: {},
    });
    await services.runner.idle();
    o = await overview(rec.id);
    expect(o.toTranscribe).toEqual([]);
    // Le micro n'a pas été retranscrit : toujours une seule transcription pour la piste 2.
    const runs = db
      .prepare('SELECT audio_index FROM transcriptions ORDER BY audio_index')
      .all() as { audio_index: number }[];
    expect(runs.map((r) => r.audio_index)).toEqual([1, 2]);
  });

  it('« Tout » n’est jamais transcrit en plus des voix séparées ni pris pour une voix', async () => {
    await setup();
    const rec = await importFile(fx.obsMkv);
    const o = await overview(rec.id);
    expect(o.tracks.map((t) => [t.title, t.role, t.roleSource, t.confirmed])).toEqual([
      ['Tout', 'mix', 'title', false],
      ['Micro', 'mic', 'title', false],
      ['Discord', 'discord', 'title', false],
    ]);
    expect(o.tracks[0]!.usedForTranscription).toBe(false);
    expect(o.unconfirmed).toEqual([0, 1, 2]);
  });

  it('mesure de parole d’une piste : extraits locaux, part de parole, fichiers temporaires effacés', async () => {
    process.env.FAKE_WHISPER_SCENARIO = JSON.stringify({ speechRatio: 0.4 });
    await setup();
    const rec = await importFile(fx.obsMkv);
    const res = await app.inject({
      method: 'POST',
      url: `/api/recordings/${rec.id}/tracks/2/speech`,
    });
    expect(res.statusCode).toBe(202);
    await services.runner.idle();
    const o = await overview(rec.id);
    const t = o.tracks[2] as TrackOverview & {
      speech: { ratio: number; samples: unknown[]; sampledMs: number } | null;
      speechJob: unknown;
    };
    expect(t.speech).toMatchObject({ ratio: 0.4 });
    expect(t.speech!.samples.length).toBeGreaterThanOrEqual(1);
    expect(t.speechJob).toBeNull();
    expect((o.tracks[0] as unknown as { speech: unknown }).speech).toBeNull();
    // Extraits temporaires jamais conservés.
    expect(existsSync(path.join(config.paths.processing, rec.id, 'speech'))).toBe(false);
  });

  it('échantillons répartis sur l’enregistrement, bords exclus', async () => {
    const { sampleStarts } = await import('./recordings/speech');
    expect(sampleStarts(10_000)).toEqual([0]);
    const s = sampleStarts(6 * 3_600_000);
    expect(s).toHaveLength(12);
    expect(s[0]).toBeGreaterThan(0);
    expect(s.at(-1)! + 20_000).toBeLessThan(6 * 3_600_000);
    expect([...s].sort((a, b) => a - b)).toEqual(s);
  });
});
