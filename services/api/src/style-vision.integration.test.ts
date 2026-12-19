/**
 * PR D, de bout en bout par l'API : analyse visuelle d'une référence (FFmpeg réel, FAUX modèle :
 * aucun appel à Claude API). Vérifie :
 *  - l'estimation est locale (aucun appel au modèle), montre les images exactes et un coût maximal ;
 *  - sans accord explicite (consentement, plafond ≥ coût maximal, ≤ plafond configuré), rien ne part ;
 *  - après accord : UN appel, images vérifiées, réponse validée par un schéma strict, coût enregistré,
 *    images effacées, rejeu idempotent sans nouvel appel ;
 *  - les valeurs mesurées sont apprises par le profil (source « analyse visuelle ») ;
 *  - réponse hors schéma, refus du modèle, Claude non configuré : échec explicite, rien d'inventé.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';
import { FakeModel, type FakeReply, type ModelRequest } from '@acs/editorial';
import { FFMPEG, FFPROBE, ffmpegAvailable } from '../../../tests/helpers/media-fixtures';
import { buildApp } from './app';
import { loadConfig, ROOT_DIR, type AppConfig } from './config';
import { openDatabase } from './db';
import type { Services } from './services';

const enabled = ffmpegAvailable();
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const UI = { host: '127.0.0.1:5173', 'sec-fetch-site': 'same-origin' };

let video: string;

/** Réponse valide pour les images demandées (sous-titres blancs en bas, facecam sur 2/3). */
function goodReport(req: ModelRequest): FakeReply {
  return {
    kind: 'json',
    value: {
      frames: req.images.map((img, i) => ({
        label: img.label,
        captions: {
          visible: true,
          position: 'bottom_safe',
          uppercase: true,
          textColor: '#ffffff',
          highlightColor: i % 2 ? '#FFD400' : null,
          lines: 2,
          lineHeight: 0.045,
        },
        facecam: { visible: i % 3 !== 2, height: i % 3 !== 2 ? 0.33 : 0 },
        layout: 'facecam_top',
      })),
    },
    usage: { inputTokens: 5_000, outputTokens: 1_200 },
  };
}

async function setup(model: FakeModel | null) {
  const storage = mkdtempSync(path.join(tmpdir(), 'acs-style-vision-'));
  mkdirSync(path.join(storage, 'config'), { recursive: true });
  const config: AppConfig = loadConfig(
    { NODE_ENV: 'test', STORAGE_DIR: storage, FFMPEG_PATH: FFMPEG, FFPROBE_PATH: FFPROBE },
    ROOT_DIR,
  );
  const db = openDatabase(':memory:');
  const { app, services } = buildApp({ config, db, model });
  const call = async (method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const res = await app.inject({
      method,
      url,
      headers: UI,
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
    return { status: res.statusCode, body: (res.body ? res.json() : null) as Json };
  };
  const profile = await call('POST', '/api/style-profiles', {
    name: 'Shorts vision',
    contentTypes: ['gaming'],
  });
  const up = await app.inject({
    method: 'POST',
    url: `/api/style-references/upload?${new URLSearchParams({
      name: 'reference.mp4',
      profileId: profile.body.profile.id,
    })}`,
    headers: { ...UI, 'content-type': 'application/octet-stream' },
    payload: readFileSync(video),
  });
  expect(up.statusCode, up.body).toBeLessThan(300);
  return {
    app: app as FastifyInstance,
    services: services as Services,
    config,
    call,
    profileId: profile.body.profile.id as string,
    refId: (up.json() as Json).reference.id as string,
  };
}

const visionDir = (config: AppConfig) => path.join(config.paths.processing, 'style-vision');

describe.skipIf(!enabled)('PR D : analyse visuelle d’une référence (faux modèle)', () => {
  beforeAll(() => {
    const dir = mkdtempSync(path.join(tmpdir(), 'acs-style-vision-fx-'));
    video = path.join(dir, 'reference.mp4');
    execFileSync(FFMPEG, [
      ...['-v', 'error', '-nostdin', '-y'],
      ...['-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=30:d=12'],
      ...['-f', 'lavfi', '-i', 'sine=f=440:d=12:sample_rate=48000'],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', video],
    ]);
  });

  it('estimation locale : images exactes, coût maximal sous le plafond, AUCUN appel', async () => {
    const fake = new FakeModel(goodReport);
    const { call, config, refId, app } = await setup(fake);
    const e = await call('POST', `/api/style-references/${refId}/vision/estimate`, {});
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    expect(e.body.frames).toHaveLength(config.styleReferences.vision.frames);
    // Vidéo 360×640 : jamais agrandie (au plus 1024 px de haut).
    expect(e.body.frames[0]).toMatchObject({ label: 'F1', width: 360, height: 640 });
    expect(e.body.maxUsd).toBeGreaterThanOrEqual(e.body.estimateUsd);
    expect(e.body.maxUsd).toBeLessThanOrEqual(e.body.limitUsd);
    expect(e.body.claudeConfigured).toBe(true);
    const img = await app.inject({
      method: 'GET',
      url: `/api/style-vision/${e.body.estimateId}/frames/F1`,
      headers: UI,
    });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/jpeg');
    expect(fake.calls).toHaveLength(0);
  });

  it('sans accord explicite : rien ne part', async () => {
    const fake = new FakeModel(goodReport);
    const { call, refId, config } = await setup(fake);
    const e = (await call('POST', `/api/style-references/${refId}/vision/estimate`, {})).body;
    const base = { requestId: randomUUID(), estimateId: e.estimateId };
    // Pas de consentement.
    const a = await call('POST', `/api/style-references/${refId}/vision`, {
      ...base,
      acceptMaxUsd: e.maxUsd,
    });
    expect(a.status).toBe(400);
    // Plafond accepté inférieur au coût maximal.
    const b = await call('POST', `/api/style-references/${refId}/vision`, {
      ...base,
      acceptMaxUsd: e.maxUsd / 2,
      consent: true,
    });
    expect(b.body.error.code).toBe('BUDGET_NOT_CONFIRMED');
    // Plafond accepté au-delà du plafond configuré.
    const c = await call('POST', `/api/style-references/${refId}/vision`, {
      ...base,
      acceptMaxUsd: config.styleReferences.vision.maxUsd + 1,
      consent: true,
    });
    expect(c.body.error.code).toBe('BUDGET_OVERRUN');
    // Estimation inconnue.
    const d = await call('POST', `/api/style-references/${refId}/vision`, {
      requestId: randomUUID(),
      estimateId: randomUUID(),
      acceptMaxUsd: e.maxUsd,
      consent: true,
    });
    expect(d.status).toBe(409);
    expect(fake.calls).toHaveLength(0);
  });

  it('après accord : UN appel, réponse validée, coût enregistré, images effacées, profil appris', async () => {
    const fake = new FakeModel(goodReport);
    const { call, refId, services, config, profileId } = await setup(fake);
    const e = (await call('POST', `/api/style-references/${refId}/vision/estimate`, {})).body;
    const body = {
      requestId: randomUUID(),
      estimateId: e.estimateId,
      acceptMaxUsd: e.maxUsd,
      consent: true,
    };
    const r = await call('POST', `/api/style-references/${refId}/vision`, body);
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    await services.runner.idle();
    expect(fake.calls).toHaveLength(1);
    const req = fake.calls[0]!;
    expect(req).toMatchObject({ stage: 'style_vision', schemaName: 'style_vision_report' });
    expect(req.images.map((i) => i.label)).toEqual(e.frames.map((f: Json) => f.label));
    const runs = (await call('GET', `/api/style-references/${refId}/vision`)).body;
    expect(runs.runs[0]).toMatchObject({ status: 'succeeded', frames: e.frames.length });
    expect(runs.runs[0].costUsd).toBeGreaterThan(0);
    expect(runs.runs[0].costUsd).toBeLessThanOrEqual(body.acceptMaxUsd);
    expect(runs.totalSpentUsd).toBe(runs.runs[0].costUsd);
    expect(runs.runs[0].values).toMatchObject({
      'sous_titres.enabled': true,
      'sous_titres.position': 'bottom_safe',
      'sous_titres.uppercase': true,
      'sous_titres.color': '#FFFFFF',
      'sous_titres.highlightColor': '#FFD400',
      'sous_titres.maxLines': 2,
      'cadrage.layoutPreset': 'facecam_top',
      'cadrage.facecamShare': 0.33,
    });
    // Images envoyées : jamais conservées.
    expect(existsSync(visionDir(config)) ? readdirSync(visionDir(config)) : []).toEqual([]);
    // Rejeu du même accord : même analyse, aucun nouvel appel.
    const again = await call('POST', `/api/style-references/${refId}/vision`, body);
    expect(again.body.id).toBe(r.body.id);
    await services.runner.idle();
    expect(fake.calls).toHaveLength(1);
    // Estimation consommée : une nouvelle analyse demande une nouvelle estimation.
    const reuse = await call('POST', `/api/style-references/${refId}/vision`, {
      ...body,
      requestId: randomUUID(),
    });
    expect(reuse.status).toBe(409);
    // Le profil apprend les valeurs visuelles (source « vision »).
    const l = await call('POST', `/api/style-profiles/${profileId}/learn`, {
      requestId: randomUUID(),
    });
    expect(l.status, JSON.stringify(l.body)).toBeLessThan(300);
    expect(l.body.draft.features['sous_titres.position']).toMatchObject({
      value: 'bottom_safe',
      origin: 'learned',
      sources: ['vision'],
    });
    expect(l.body.draft.features['cadrage.layoutPreset']).toMatchObject({
      value: 'facecam_top',
      sources: ['vision'],
    });
  });

  it('réponse hors schéma ou refus : échec explicite, coût enregistré, rien d’appris', async () => {
    for (const [reply, code] of [
      [
        (req: ModelRequest): FakeReply => {
          const good = goodReport(req) as { value: { frames: unknown[] } };
          return { kind: 'json', value: { frames: good.value.frames.slice(1) } };
        },
        'CLAUDE_INVALID_RESPONSE',
      ],
      [
        (req: ModelRequest): FakeReply => {
          const good = goodReport(req) as { value: { frames: Json[] } };
          good.value.frames[0]!['caption_text'] = 'GG Théo';
          return { kind: 'json', value: good.value };
        },
        'CLAUDE_INVALID_RESPONSE',
      ],
      [(): FakeReply => ({ kind: 'refused', category: null }), 'CLAUDE_REFUSED'],
    ] as const) {
      const fake = new FakeModel(reply);
      const { call, refId, services, profileId } = await setup(fake);
      const e = (await call('POST', `/api/style-references/${refId}/vision/estimate`, {})).body;
      await call('POST', `/api/style-references/${refId}/vision`, {
        requestId: randomUUID(),
        estimateId: e.estimateId,
        acceptMaxUsd: e.maxUsd,
        consent: true,
      });
      await services.runner.idle();
      const run = (await call('GET', `/api/style-references/${refId}/vision`)).body.runs[0];
      expect(run.status).toBe('failed');
      expect(run.error.code).toBe(code);
      expect(run.costUsd).toBeGreaterThan(0);
      expect(run.values).toBeNull();
      const l = await call('POST', `/api/style-profiles/${profileId}/learn`, {
        requestId: randomUUID(),
      });
      expect(l.body.draft?.features?.['sous_titres.position']).toBeUndefined();
    }
  });

  it('Claude non configuré : estimation possible, appel refusé', async () => {
    const { call, refId } = await setup(null);
    const e = (await call('POST', `/api/style-references/${refId}/vision/estimate`, {})).body;
    expect(e.claudeConfigured).toBe(false);
    const r = await call('POST', `/api/style-references/${refId}/vision`, {
      requestId: randomUUID(),
      estimateId: e.estimateId,
      acceptMaxUsd: e.maxUsd,
      consent: true,
    });
    expect(r.body.error.code).toBe('CLAUDE_NOT_CONFIGURED');
  });
});
