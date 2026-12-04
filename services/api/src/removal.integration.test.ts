/**
 * Retrait d'un enregistrement (migration 14), de bout en bout par l'API : FFmpeg réel,
 * transcription simulée, faux modèle (aucun appel réel à Claude).
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FakeModel } from '@acs/editorial';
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
import type { RemovalPreview } from './recordings/removal';
import type { Services } from './services';

const FAKE_WORKER = fileURLToPath(
  new URL('../../../tests/helpers/fake-whisper-worker.mjs', import.meta.url),
);
const enabled = ffmpegAvailable();

let video: string;
let app: FastifyInstance;
let services: Services;
let db: Db;
let config: AppConfig;

async function setup() {
  const storage = await mkdtemp(path.join(tmpdir(), 'acs-removal-'));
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
      WHISPER_WORKER_COMMAND: JSON.stringify([process.execPath, FAKE_WORKER]),
      ANALYSIS_PRIVACY_FILE: path.join(storage, 'config', 'privacy.json'),
    },
    ROOT_DIR,
  );
  db = openDatabase(':memory:');
  ({ app, services } = buildApp({ config, db, model: new FakeModel(scenarioScript) }));
}

const call = async <T = Record<string, unknown>>(
  method: 'GET' | 'POST',
  url: string,
  payload?: Record<string, unknown>,
) => {
  const res = await app.inject(payload === undefined ? { method, url } : { method, url, payload });
  return { status: res.statusCode, body: res.json<T>() };
};

const n = (table: string, recId: string) =>
  (
    db.prepare(`SELECT count(*) AS n FROM ${table} WHERE recording_id = ?`).get(recId) as {
      n: number;
    }
  ).n;

/** Import, transcription, analyse, une proposition acceptée et son projet de clip. */
async function fullRecording(): Promise<{ rec: RecordingDto; proposalId: string }> {
  const rec = (await call<{ recording: RecordingDto }>('POST', '/api/recordings', { path: video }))
    .body.recording;
  await call('POST', `/api/recordings/${rec.id}/transcriptions`, {});
  await services.runner.idle();
  const run = await call<{ run: { id: string } }>('POST', `/api/recordings/${rec.id}/analyses`, {
    mode: 'claude',
    acceptBudgetUsd: config.analysis.maxCostUsd,
    review: false,
  });
  expect(run.status).toBeLessThan(300);
  await services.runner.idle();
  const items = (
    await call<{ items: { proposal: { id: string } }[] }>(
      'GET',
      `/api/recordings/${rec.id}/proposals?status=all`,
    )
  ).body.items;
  const proposalId = items[0]!.proposal.id;
  const d = await call('POST', `/api/proposals/${proposalId}/decision`, {
    requestId: randomUUID(),
    decision: 'accepted',
  });
  expect(d.status).toBe(200);
  const p = await call('POST', `/api/proposals/${proposalId}/clip-project`, {
    requestId: randomUUID(),
  });
  expect(p.status).toBeLessThan(300);
  // Un accord d'export (journal en ajout seul, référence l'enregistrement).
  const consent = await call('POST', `/api/recordings/${rec.id}/export-audio`, {
    requestId: randomUUID(),
    kind: 'consent',
    subject: 'discord_voices',
    action: 'granted',
    note: 'accord oral',
  });
  expect(consent.status).toBeLessThan(300);
  return { rec, proposalId };
}

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

describe.skipIf(!enabled)('Retrait d’un enregistrement', () => {
  beforeAll(() => {
    video = createTalkVideo(mkdtempSync(path.join(tmpdir(), 'acs-removal-video-')), 120);
    process.env.FAKE_WHISPER_SCENARIO = JSON.stringify({
      language: 'fr',
      tracks: { '0': SCENARIO_MIC, '1': SCENARIO_DISCORD },
    });
  }, 120_000);

  afterEach(async () => {
    await app?.close();
  });

  it('aperçu : ce qui sera effacé, ce qui est conservé ; rien n’est modifié', async () => {
    await setup();
    const { rec } = await fullRecording();
    const before = n('transcriptions', rec.id);
    const r = await call<RemovalPreview>('GET', `/api/recordings/${rec.id}/removal`);
    expect(r.status).toBe(200);
    expect(r.body.blockers).toEqual([]);
    expect(r.body.willDelete.transcriptions).toBeGreaterThan(0);
    expect(r.body.willDelete.analyses).toBeGreaterThanOrEqual(1);
    expect(r.body.willDelete.proposals).toBeGreaterThan(0);
    expect(r.body.willDelete.clipProjects).toBe(1);
    expect(r.body.kept.join(' ')).toContain('vidéo originale');
    expect(n('transcriptions', rec.id)).toBe(before);
  });

  it('retrait : données dérivées effacées, original intact, journaux conservés, masqué partout', async () => {
    await setup();
    const { rec } = await fullRecording();
    const originalHash = sha(video);
    const files = (
      db.prepare('SELECT rel_path FROM media_derivatives WHERE recording_id = ?').all(rec.id) as {
        rel_path: string;
      }[]
    ).map((f) => path.join(config.paths.storage, f.rel_path));
    expect(files.length).toBeGreaterThan(0);
    const feedback = (
      db.prepare('SELECT count(*) AS n FROM feedback_events').get() as { n: number }
    ).n;

    // Confirmation explicite obligatoire : le nom exact du fichier.
    const wrong = await call('POST', `/api/recordings/${rec.id}/removal`, {
      confirmFileName: 'autre.mp4',
    });
    expect(wrong.status).toBe(400);
    expect(n('transcriptions', rec.id)).toBeGreaterThan(0);

    const res = await call<RemovalPreview & { removedAt: string }>(
      'POST',
      `/api/recordings/${rec.id}/removal`,
      { confirmFileName: rec.fileName },
    );
    expect(res.status).toBe(200);
    expect(res.body.removedAt).toBeTruthy();

    for (const t of [
      'transcriptions',
      'transcript_segments',
      'analysis_runs',
      'clip_proposals',
      'clip_projects',
      'review_moments',
      'media_derivatives',
      'jobs',
      'content_detections',
      'source_integrity_manifests',
    ]) {
      expect(n(t, rec.id), t).toBe(0);
    }
    for (const f of files) expect(existsSync(f), f).toBe(false);
    // L'original n'est jamais touché ; les journaux en ajout seul restent intacts.
    expect(sha(video)).toBe(originalHash);
    expect(n('export_audio_events', rec.id)).toBeGreaterThan(0);
    expect((db.prepare('SELECT count(*) AS n FROM feedback_events').get() as { n: number }).n).toBe(
      feedback,
    );
    expect(
      db.prepare(`SELECT action FROM recording_removals WHERE recording_id = ?`).all(rec.id),
    ).toEqual([{ action: 'removed' }]);
    // Masqué partout ; plus aucune transcription ni analyse (payante) possible.
    const listed = (await call<{ recordings: { id: string }[] }>('GET', '/api/recordings')).body;
    expect(listed.recordings.map((r) => r.id)).not.toContain(rec.id);
    expect((await call('GET', `/api/recordings/${rec.id}`)).status).toBe(404);
    expect((await call('POST', `/api/recordings/${rec.id}/transcriptions`, {})).status).toBe(404);
    expect(
      (
        await call('POST', `/api/recordings/${rec.id}/analyses`, {
          mode: 'claude',
          acceptBudgetUsd: config.analysis.maxCostUsd,
        })
      ).status,
    ).toBe(404);
    expect(
      (await call('POST', `/api/recordings/${rec.id}/removal`, { confirmFileName: rec.fileName }))
        .status,
    ).toBe(404);
  });

  it('réimporter le même fichier le rétablit, à son emplacement actuel, sans ses anciennes données', async () => {
    await setup();
    const { rec } = await fullRecording();
    await call('POST', `/api/recordings/${rec.id}/removal`, { confirmFileName: rec.fileName });
    const back = await call<{ recording: RecordingDto; created: boolean }>(
      'POST',
      '/api/recordings',
      { path: video },
    );
    expect(back.status).toBe(201);
    expect(back.body.recording.id).toBe(rec.id);
    expect(back.body.recording.removedAt).toBeNull();
    expect(n('transcriptions', rec.id)).toBe(0);
    expect(
      (
        db
          .prepare(`SELECT action FROM recording_removals WHERE recording_id = ? ORDER BY id`)
          .all(rec.id) as { action: string }[]
      ).map((r) => r.action),
    ).toEqual(['removed', 'restored']);
  });

  it('refusé tant qu’un traitement est en cours ou qu’un éditeur est ouvert', async () => {
    await setup();
    const rec = (
      await call<{ recording: RecordingDto }>('POST', '/api/recordings', { path: video })
    ).body.recording;
    // Traitement actif simulé.
    db.prepare(
      `INSERT INTO jobs (id, type, lane, target_key, recording_id, status)
       VALUES (?, 'transcribe_recording', 'heavy', 'cible-test', ?, 'running')`,
    ).run(randomUUID(), rec.id);
    const busy = await call<RemovalPreview>('GET', `/api/recordings/${rec.id}/removal`);
    expect(busy.body.blockers.map((b) => b.kind)).toEqual(['job']);
    const refused = await call<{ error: { code: string; message: string } }>(
      'POST',
      `/api/recordings/${rec.id}/removal`,
      { confirmFileName: rec.fileName },
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toContain('traitement en cours');
    db.prepare(`UPDATE jobs SET status = 'succeeded' WHERE recording_id = ?`).run(rec.id);

    // Éditeur ouvert : bail valide sur un dérivé de l'enregistrement.
    const key = 'k'.repeat(64);
    db.prepare(
      `INSERT INTO media_derivatives (id, cache_key, recording_id, source_fingerprint, kind,
         rel_path, params_json, generator_version, retention, size_bytes)
       VALUES (?, ?, ?, 'fp', 'waveform', 'processing/x/y.dat', '{}', 1, 'cache', 1)`,
    ).run(randomUUID(), key, rec.id);
    db.prepare(
      `INSERT INTO derivative_leases (cache_key, holder, expires_at) VALUES (?, 'editor:p:s', ?)`,
    ).run(key, new Date(Date.now() + 60_000).toISOString());
    const held = await call<RemovalPreview>('GET', `/api/recordings/${rec.id}/removal`);
    expect(held.body.blockers.map((b) => b.kind)).toEqual(['editor']);
    expect(
      (await call('POST', `/api/recordings/${rec.id}/removal`, { confirmFileName: rec.fileName }))
        .status,
    ).toBe(409);
  });
});
