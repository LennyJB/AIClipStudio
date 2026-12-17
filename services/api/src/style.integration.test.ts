/**
 * Étape 10, de bout en bout par l'API : vidéos de référence et paires brut + montage analysées
 * localement (FFmpeg réel), profils (brouillon, validation, versions), application aux nouveaux
 * projets selon le format de l'extrait, apprentissage depuis l'éditeur. Faux modèle : aucun appel
 * à Claude API ; aucune vidéo n'est envoyée nulle part.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
import type { Services } from './services';

const FAKE_WORKER = fileURLToPath(
  new URL('../../../tests/helpers/fake-whisper-worker.mjs', import.meta.url),
);
const enabled = ffmpegAvailable();

let dir: string;
let reference: string;
let raw: string;
let pairEdited: string;
let audioOnly: string;
let master: string;
let app: FastifyInstance;
let services: Services;
let db: Db;
let config: AppConfig;

const ff = (args: string[]) => execFileSync(FFMPEG, ['-v', 'error', '-nostdin', '-y', ...args]);
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');

async function setup() {
  const storage = await mkdtemp(path.join(tmpdir(), 'acs-style-api-'));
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

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const call = async <T = Json>(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
) => {
  const res = await app.inject(
    payload === undefined ? { method, url } : { method, url, payload: payload as Json },
  );
  return { status: res.statusCode, body: (res.body ? res.json() : null) as T };
};

/** En-têtes d'une requête de l'interface (même origine). */
const UI = { host: '127.0.0.1:5173', 'sec-fetch-site': 'same-origin' };
/** Téléverse un fichier (corps brut) ; `name` : nom AFFICHÉ envoyé par le navigateur. */
const upload = async (
  file: string,
  query: Record<string, string | number> = {},
  url = '/api/style-references/upload',
  method: 'POST' | 'PUT' = 'POST',
  name = path.basename(file),
) => {
  const qs = new URLSearchParams({
    name,
    ...Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])),
  });
  const res = await app.inject({
    method,
    url: `${url}?${qs.toString()}`,
    headers: { ...UI, 'content-type': 'application/octet-stream' },
    payload: readFileSync(file),
  });
  return { status: res.statusCode, body: res.json() as Json };
};
const attachRaw = (id: string, file: string, query: Record<string, string | number> = {}) =>
  upload(file, query, `/api/style-references/${id}/raw`, 'PUT');
/** Vidéo montée téléversée, puis (paire) vidéo brute associée. */
const importRef = async (b: {
  kind: 'edited' | 'pair';
  path: string;
  rawPath?: string;
  profileId?: string;
}) => {
  const r = await upload(b.path, b.profileId ? { profileId: b.profileId } : {});
  if (b.kind !== 'pair' || r.status >= 300) return r;
  const a = await attachRaw(r.body.reference.id, b.rawPath!);
  expect(a.status, JSON.stringify(a.body)).toBe(200);
  return { status: r.status, body: { ...r.body, reference: a.body.reference } };
};
/** Fichiers présents dans le stockage géré des références (chemins relatifs). */
const managedFiles = () => {
  const root = path.join(config.paths.storage, 'style-references');
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else out.push(path.relative(root, path.join(d, e.name)).split(path.sep).join('/'));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
};
const analyze = async (id: string) => {
  const r = await call('POST', `/api/style-references/${id}/analyze`, {});
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  expect(r.body.job).toMatchObject({ type: 'analyze_style_reference', lane: 'heavy' });
  await services.runner.idle();
  return (await call('GET', `/api/style-references/${id}`)).body.reference;
};
const profile = async (id: string) => (await call('GET', `/api/style-profiles/${id}`)).body;
const learn = (id: string) =>
  call('POST', `/api/style-profiles/${id}/learn`, { requestId: randomUUID() });
const validate = async (id: string) => {
  const p = await profile(id);
  return call('POST', `/api/style-profiles/${id}/validate`, {
    requestId: randomUUID(),
    version: p.draft.version,
    featuresHash: p.draft.hash,
  });
};
const editDraft = async (id: string, set: Json, clear: string[] = []) => {
  const p = await profile(id);
  return call('PUT', `/api/style-profiles/${id}/draft`, {
    requestId: randomUUID(),
    baseVersion: p.versions.at(-1)?.version ?? 0,
    set,
    clear,
  });
};

/** Import, transcription, analyse (faux modèle), acceptation de la proposition « clip ». */
async function acceptedClip(video: string) {
  const rec = (await call<{ recording: RecordingDto }>('POST', '/api/recordings', { path: video }))
    .body.recording;
  await call('POST', `/api/recordings/${rec.id}/transcriptions`, {});
  await services.runner.idle();
  await call('POST', `/api/recordings/${rec.id}/analyses`, {
    mode: 'claude',
    acceptBudgetUsd: config.analysis.maxCostUsd,
    review: false,
  });
  await services.runner.idle();
  const l = await call('GET', `/api/recordings/${rec.id}/proposals`);
  const clip = l.body.items.find((i: Json) => i.proposal.tier === 'clip').proposal;
  await call('POST', `/api/proposals/${clip.id}/decision`, {
    requestId: randomUUID(),
    decision: 'accepted',
  });
  await call('POST', `/api/recordings/${rec.id}/export-audio`, {
    requestId: randomUUID(),
    kind: 'declaration',
    subject: 'mic_composition',
    payload: { creatorVoice: 'present', otherVoices: 'absent' },
  });
  return { rec, clip };
}
const createProject = (pid: string) =>
  call('POST', `/api/proposals/${pid}/clip-project`, { requestId: randomUUID() });

describe.skipIf(!enabled)(
  'Étape 10 : style de montage (API, FFmpeg réel, aucun appel externe)',
  () => {
    beforeAll(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'acs-style-fx-'));
      // Référence montée : 4 plans de couleurs différentes (coupes nettes), 12 s, son avec un silence.
      reference = path.join(dir, 'reference-autre-createur.mp4');
      ff([
        ...['-f', 'lavfi', '-i', 'color=c=red:s=180x320:r=30:d=3'],
        ...['-f', 'lavfi', '-i', 'color=c=blue:s=180x320:r=30:d=3'],
        ...['-f', 'lavfi', '-i', 'color=c=green:s=180x320:r=30:d=3'],
        ...['-f', 'lavfi', '-i', 'color=c=white:s=180x320:r=30:d=3'],
        ...['-f', 'lavfi', '-i', 'sine=f=440:d=8:sample_rate=48000'],
        ...['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=2'],
        ...['-f', 'lavfi', '-i', 'sine=f=660:d=2:sample_rate=48000'],
        ...['-filter_complex', '[0][1][2][3]concat=n=4:v=1:a=0[v];[4][5][6]concat=n=3:v=0:a=1[a]'],
        ...[
          '-map',
          '[v]',
          '-map',
          '[a]',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          reference,
        ],
      ]);
      // Brut : 60 s, son « en créneaux » non périodique (alignable) ; montage : 3 extraits du brut.
      raw = path.join(dir, 'brut.mkv');
      ff([
        ...['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=15:d=60'],
        ...['-f', 'lavfi', '-i', 'anoisesrc=d=60:c=pink:a=0.5:r=48000:seed=3'],
        ...[
          '-filter_complex',
          "[1]volume='if(gt(sin(t*1.3)+sin(t*2.7)+sin(t*0.61),0),1,0.08)':eval=frame[a]",
        ],
        ...[
          '-map',
          '0:v',
          '-map',
          '[a]',
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-c:a',
          'flac',
          raw,
        ],
      ]);
      pairEdited = path.join(dir, 'montage.mp4');
      ff([
        '-i',
        raw,
        ...['-f', 'lavfi', '-i', 'color=c=red:s=180x320:r=30:d=4'],
        ...['-f', 'lavfi', '-i', 'color=c=blue:s=180x320:r=30:d=6'],
        ...['-f', 'lavfi', '-i', 'color=c=yellow:s=180x320:r=30:d=4'],
        ...[
          '-filter_complex',
          '[0:a]atrim=5:9,asetpts=PTS-STARTPTS[a1];[0:a]atrim=20:26,asetpts=PTS-STARTPTS[a2];' +
            '[0:a]atrim=40:44,asetpts=PTS-STARTPTS[a3];[a1][a2][a3]concat=n=3:v=0:a=1[a];' +
            '[1][2][3]concat=n=3:v=1:a=0[v]',
        ],
        ...[
          '-map',
          '[v]',
          '-map',
          '[a]',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          pairEdited,
        ],
      ]);
      audioOnly = path.join(dir, 'son.mkv');
      ff(['-f', 'lavfi', '-i', 'sine=f=440:d=3', '-c:a', 'flac', audioOnly]);
      master = createTalkVideo(mkdtempSync(path.join(tmpdir(), 'acs-style-video-')), 180);
      process.env.FAKE_WHISPER_SCENARIO = JSON.stringify({
        language: 'fr',
        tracks: { '0': SCENARIO_MIC, '1': SCENARIO_DISCORD },
      });
    }, 180_000);

    afterEach(async () => {
      vi.restoreAllMocks();
      await app?.close();
      db?.close();
    });

    it('profils fournis : six par format et trois par jeu (aucun validé) ; catalogue honnête sur ce qui est mesurable', async () => {
      await setup();
      const p = (await call('GET', '/api/style-profiles')).body.profiles;
      expect(p.map((x: Json) => [x.id, x.gameId])).toEqual([
        ['gaming', null],
        ['valorant', 'valorant'],
        ['fortnite', 'fortnite'],
        ['minecraft', 'minecraft'],
        ['just_chatting', null],
        ['reaction', null],
        ['podcast', null],
        ['irl', null],
        ['mixed', null],
      ]);
      expect(p.every((x: Json) => x.activeVersion === null && x.builtin)).toBe(true);
      const c = (await call('GET', '/api/style/catalog')).body;
      const font = c.features.find((f: Json) => f.key === 'sous_titres.font');
      // La police ne se lit pas sur quelques images : jamais « apprise » d'une référence.
      expect(font.measuredBy).toEqual(['editor']);
      expect(font.note).toMatch(/même par l’analyse visuelle/u);
      // Position des sous-titres : lisible par l'analyse visuelle (Claude, sur accord, PR D).
      const pos = c.features.find((f: Json) => f.key === 'sous_titres.position');
      expect(pos.measuredBy).toEqual(['editor', 'vision']);
      expect(pos.note).toMatch(/OCR|reconnaissance de texte/u);
      expect(c.features.find((f: Json) => f.key === 'audio.musicBed').measuredBy).toEqual([]);
    });

    it('référence montée : analysée localement, seulement des grandeurs ; aucun chemin exposé ; original intact ; aucun appel réseau', async () => {
      await setup();
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const before = sha(reference);
      const r = await importRef({ kind: 'edited', path: reference, profileId: 'gaming' });
      expect(r.status).toBe(201);
      expect(JSON.stringify(r.body)).not.toContain(dir);
      expect(r.body.reference).toMatchObject({
        status: 'pending',
        fileName: 'reference-autre-createur.mp4',
      });
      const a = await analyze(r.body.reference.id);
      expect(a.status).toBe('analyzed');
      const v = a.analysis.observation.values;
      expect(v['format.vertical']).toBe(true);
      expect(v['rythme.cutsPerMinute']).toBeCloseTo(15, 0); // 3 coupes en 12 s
      expect(v['rythme.shotMedianMs']).toBeGreaterThan(2500);
      expect(v['audio.silenceShare']).toBeGreaterThan(0.1);
      expect(v['audio.loudnessLufs']).toBeLessThan(0);
      for (const k of Object.keys(v))
        expect(k).not.toMatch(/^(sous_titres|cadrage|zooms|effets)\./u);
      expect(a.analysis.limits.join(' ')).toMatch(/sous-titres, facecam/u);
      expect(JSON.stringify(a)).not.toContain(dir);
      expect(sha(reference)).toBe(before);
      expect(fetchSpy).not.toHaveBeenCalled();
      // Même fichier : la référence existante est renvoyée.
      expect(await importRef({ kind: 'edited', path: reference })).toMatchObject({
        status: 200,
        body: { created: false },
      });
    });

    it('téléversements refusés : format, nom, type de corps, origine, sans image, profil inconnu, brut identique ; rien ne reste', async () => {
      await setup();
      const code = async (p: Promise<{ status: number; body: Json }>) => {
        const r = await p;
        return [r.status, r.body.error?.code];
      };
      // Format : la vidéo montée doit être MP4/MOV/M4V.
      expect(await code(upload(raw))).toEqual([400, 'MEDIA_UNSUPPORTED']);
      // Nom affiché seulement : aucun chemin.
      expect(await code(upload(reference, {}, undefined, 'POST', '../x.mp4'))).toEqual([
        400,
        'VALIDATION_FAILED',
      ]);
      // Son seul déguisé en MP4 : refusé par la sonde, pas par l'extension.
      expect(await code(upload(audioOnly, {}, undefined, 'POST', 'son.mp4'))).toEqual([
        400,
        'MEDIA_UNSUPPORTED',
      ]);
      // Fichier qui n'est pas une vidéo.
      const junk = path.join(dir, 'faux.mp4');
      writeFileSync(junk, 'pas une vidéo');
      expect(await code(upload(junk))).toEqual([400, 'MEDIA_UNSUPPORTED']);
      expect(await code(upload(reference, { profileId: 'inexistant' }))).toEqual([
        404,
        'NOT_FOUND',
      ]);
      // JSON (ancien import par chemin) : la route n'existe plus.
      const legacy = await call('POST', '/api/style-references', {
        kind: 'edited',
        path: reference,
      });
      expect(legacy.status).toBe(404);
      const json = await app.inject({
        method: 'POST',
        url: '/api/style-references/upload?name=a.mp4',
        headers: { ...UI, 'content-type': 'application/json' },
        payload: { path: reference },
      });
      expect(json.json().error.code).toBe('VALIDATION_FAILED');
      // Autre origine : refusée avant toute écriture.
      const cross = await app.inject({
        method: 'POST',
        url: '/api/style-references/upload?name=a.mp4',
        headers: {
          ...UI,
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/octet-stream',
        },
        payload: readFileSync(reference),
      });
      expect(cross.statusCode).toBe(403);
      // Brut identique au montage : refusé.
      const r = await upload(pairEdited);
      expect(r.status).toBe(201);
      expect(await code(attachRaw(r.body.reference.id, pairEdited))).toEqual([
        400,
        'VALIDATION_FAILED',
      ]);
      // Brut sans son : l'alignement se fait sur le son.
      const mute = path.join(dir, 'muet.mkv');
      ff([
        ...['-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=10:d=2'],
        ...['-c:v', 'libx264', '-preset', 'ultrafast', mute],
      ]);
      expect(await code(attachRaw(r.body.reference.id, mute))).toEqual([400, 'MEDIA_UNSUPPORTED']);
      // Extrait incohérent.
      expect(await code(attachRaw(r.body.reference.id, raw, { startMs: 5000 }))).toEqual([
        400,
        'VALIDATION_FAILED',
      ]);
      expect(
        await code(attachRaw(r.body.reference.id, raw, { startMs: 5000, endMs: 5500 })),
      ).toEqual([400, 'VALIDATION_FAILED']);
      // Seule la copie acceptée reste ; aucun fichier temporaire.
      expect(managedFiles()).toEqual([
        `${r.body.reference.id.slice(0, 2)}/${r.body.reference.id}-edited.mp4`,
      ]);
    });

    it('taille : plafond STYLE_REFERENCE_MAX_MB (413), espace disque insuffisant (507), corps tronqué ; rien ne reste', async () => {
      await setup();
      const size = readFileSync(reference).length;
      const store = services.style.store as unknown as { maxBytes: number };
      store.maxBytes = size - 1;
      const big = await upload(reference);
      expect([big.status, big.body.error.code]).toEqual([413, 'FILE_TOO_LARGE']);
      expect(big.body.error.details).toMatchObject({ sizeBytes: size, maxBytes: size - 1 });
      store.maxBytes = 8 * 1024 ** 3;
      const free = vi.spyOn(services.style.store, 'freeBytes').mockResolvedValue(1024);
      const low = await upload(reference);
      expect([low.status, low.body.error.code]).toEqual([507, 'DISK_SPACE_LOW']);
      expect(low.body.error.details).toMatchObject({ neededBytes: size, freeBytes: 1024 });
      free.mockRestore();
      // Taille annoncée supérieure aux octets reçus : fichier incomplet refusé.
      const truncated = await app.inject({
        method: 'POST',
        url: '/api/style-references/upload?name=a.mp4',
        headers: {
          ...UI,
          'content-type': 'application/octet-stream',
          'content-length': String(size),
        },
        payload: readFileSync(reference).subarray(0, 1000),
      });
      expect(truncated.statusCode).toBeGreaterThanOrEqual(400);
      expect(managedFiles()).toEqual([]);
      expect((await call('GET', '/api/style-references')).body.references).toEqual([]);
    });

    it('paire brut + montage : plans retrouvés dans le brut, coupes éditoriales et part conservée', async () => {
      await setup();
      const r = await importRef({
        kind: 'pair',
        path: pairEdited,
        rawPath: raw,
        profileId: 'gaming',
      });
      expect(r.status).toBe(201);
      expect(r.body.reference).toMatchObject({
        kind: 'pair',
        rawFileName: 'brut.mkv',
        raw: { fileName: 'brut.mkv', storage: 'managed', offsetMs: null, durationMs: null },
      });
      const a = await analyze(r.body.reference.id);
      expect(a.status, JSON.stringify(a.error)).toBe('analyzed');
      expect(a.analysis.pair).toMatchObject({
        totalShots: 3,
        alignedShots: 3,
        editorialCuts: 2,
        reliable: true,
      });
      const v = a.analysis.observation.values;
      expect(v['rythme.editorialCutsPerMinute']).toBeCloseTo(8.6, 0); // 2 coupes en 14 s
      expect(v['rythme.keptRatio']).toBeCloseTo(14 / 39, 1); // 14 s gardées sur 5 → 44 s
    });

    it('profil : brouillon appris, jamais utilisé avant validation ; validation de ce qui est affiché ; valeur manuelle conservée', async () => {
      await setup();
      expect((await learn('gaming')).body.error.code).toBe('NOT_READY');
      const r = await importRef({ kind: 'edited', path: reference, profileId: 'gaming' });
      await analyze(r.body.reference.id);
      const l1 = await learn('gaming');
      expect(l1.status).toBe(200);
      expect(l1.body).toMatchObject({
        created: true,
        profile: { activeVersion: null, draftPending: true },
      });
      expect(l1.body.draft.features['rythme.cutsPerMinute']).toMatchObject({
        origin: 'learned',
        sources: ['reference'],
        samples: 1,
      });
      expect(services.style.validatedProfiles()).toEqual([]);
      // Rien de nouveau : aucune version créée.
      expect((await learn('gaming')).body.created).toBe(false);

      // Validation : l'empreinte doit être celle des valeurs affichées.
      const p = await profile('gaming');
      const bad = await call('POST', '/api/style-profiles/gaming/validate', {
        requestId: randomUUID(),
        version: p.draft.version,
        featuresHash: 'f'.repeat(64),
      });
      expect(bad.body.error.code).toBe('PRECONDITION_FAILED');
      expect((await validate('gaming')).body.profile).toMatchObject({
        activeVersion: 1,
        draftPending: false,
      });

      // Modification manuelle : nouvelle version (brouillon) ; la version validée reste la 1.
      expect((await editDraft('gaming', { 'sous_titres.sizePx': 500 })).status).toBe(400);
      const e = await editDraft('gaming', {
        'sous_titres.font': 'Inter',
        'audio.musicBed': 'discrete',
      });
      expect(e.body).toMatchObject({
        profile: { activeVersion: 1, latestVersion: 2, draftPending: true },
      });
      expect(e.body.active.features['sous_titres.font']).toBeUndefined();
      expect(e.body.changes).toEqual(['sous_titres.font', 'audio.musicBed']);
      // Concurrence : base périmée refusée.
      const stale = await call('PUT', '/api/style-profiles/gaming/draft', {
        requestId: randomUUID(),
        baseVersion: 1,
        set: { 'sous_titres.uppercase': true },
      });
      expect(stale.body.error.code).toBe('VERSION_CONFLICT');
      // Une nouvelle référence ne remplace pas la valeur manuelle.
      const r2 = await importRef({
        kind: 'pair',
        path: pairEdited,
        rawPath: raw,
        profileId: 'gaming',
      });
      await analyze(r2.body.reference.id);
      const l2 = await learn('gaming');
      expect(l2.body.draft.features['sous_titres.font']).toMatchObject({
        value: 'Inter',
        origin: 'manual',
      });
      expect(l2.body.draft.features['rythme.cutsPerMinute'].samples).toBe(2);
      expect(l2.body.profile.activeVersion).toBe(1);
      // Versions immuables : la version validée est toujours celle d'origine.
      const v1 = db
        .prepare(
          "SELECT features_json FROM style_profile_versions WHERE profile_id='gaming' AND version=1",
        )
        .get() as { features_json: string };
      expect(JSON.parse(v1.features_json)['sous_titres.font']).toBeUndefined();
    });

    it('refus d’un brouillon : jamais appliqué ni repris ; version validée intacte ; non reproposé à l’identique', async () => {
      await setup();
      const r = await importRef({ kind: 'edited', path: reference, profileId: 'valorant' });
      await analyze(r.body.reference.id);
      await call('PUT', '/api/style-profiles/valorant/draft', {
        requestId: randomUUID(),
        baseVersion: 0,
        set: { 'sous_titres.font': 'Inter' },
      });
      await validate('valorant'); // v1 validée : réglage manuel seul
      const l = await learn('valorant'); // v2 : brouillon appris (police manuelle conservée)
      expect(l.body.draft.version).toBe(2);
      expect(l.body.draft.features['sous_titres.font'].origin).toBe('manual');
      const reqId = randomUUID();
      // Seul le brouillon en attente peut être refusé.
      expect(
        (
          await call('POST', '/api/style-profiles/valorant/reject', {
            requestId: randomUUID(),
            version: 1,
          })
        ).body.error.code,
      ).toBe('PRECONDITION_FAILED');
      const rej = await call('POST', '/api/style-profiles/valorant/reject', {
        requestId: reqId,
        version: 2,
      });
      expect(rej.status).toBe(200);
      expect(rej.body).toMatchObject({
        draft: null,
        profile: { activeVersion: 1, draftPending: false, latestVersion: 2 },
      });
      expect(rej.body.versions.map((v: Json) => [v.version, v.validated, v.rejected])).toEqual([
        [1, true, false],
        [2, false, true],
      ]);
      // Rejeu idempotent ; identifiant réutilisé pour autre chose : refusé.
      expect(
        (
          await call('POST', '/api/style-profiles/valorant/reject', {
            requestId: reqId,
            version: 2,
          })
        ).status,
      ).toBe(200);
      // Une version refusée ne peut pas être validée.
      const v2 = db
        .prepare(
          "SELECT features_hash AS h FROM style_profile_versions WHERE profile_id='valorant' AND version=2",
        )
        .get() as { h: string };
      expect(
        (
          await call('POST', '/api/style-profiles/valorant/validate', {
            requestId: randomUUID(),
            version: 2,
            featuresHash: v2.h,
          })
        ).body.error.code,
      ).toBe('PRECONDITION_FAILED');
      // Réapprendre les mêmes observations : rien de nouveau n'est reproposé.
      expect((await learn('valorant')).body).toMatchObject({ created: false, draft: null });
      // Un réglage manuel part de la version validée, jamais du brouillon refusé.
      const e = await editDraft('valorant', { 'audio.musicBed': 'discrete' });
      expect(e.body.draft.version).toBe(3);
      expect(e.body.draft.features['rythme.cutsPerMinute']).toBeUndefined();
      expect(Object.keys(e.body.draft.features).sort()).toEqual([
        'audio.musicBed',
        'sous_titres.font',
      ]);
      expect(() => db.prepare('UPDATE style_profile_rejections SET version = 1').run()).toThrow(
        /ajout seul/u,
      );
    });

    it('profils personnalisés : création, types, archivage ; types d’un profil fourni non modifiables', async () => {
      await setup();
      const c = await call('POST', '/api/style-profiles', {
        name: 'Mes shorts dynamiques',
        contentTypes: ['gaming', 'irl'],
      });
      expect(c.status).toBe(201);
      const id = c.body.profile.id;
      expect(
        (await call('PATCH', `/api/style-profiles/${id}`, { archived: true })).body.profile
          .archived,
      ).toBe(true);
      expect(
        (await call('PATCH', '/api/style-profiles/gaming', { contentTypes: ['irl'] })).status,
      ).toBe(400);
      expect(
        (await call('POST', '/api/style-profiles', { name: '', contentTypes: [] })).status,
      ).toBe(400);
    });

    it('création de projet : sans profil validé, document identique ; avec profil validé, style appliqué et tracé', async () => {
      const video = await setup();
      const { clip } = await acceptedClip(video);
      const plain = await createProject(clip.id);
      expect(plain.status).toBe(201);
      expect(plain.body.document.captions.style.font).toBe('Montserrat ExtraBold');
      const projectId = plain.body.project.id;
      expect((await call('GET', `/api/clip-projects/${projectId}/style`)).body).toEqual({
        applied: false,
      });

      // Second enregistrement, profil Gaming validé (pas de segmentation : extrait considéré gaming).
      await call('PUT', '/api/style-profiles/gaming/draft', {
        requestId: randomUUID(),
        baseVersion: 0,
        set: {
          'sous_titres.font': 'Inter',
          'sous_titres.uppercase': true,
          'densite.mode': 'enrichi',
          'rythme.cutsPerMinute': 14,
        },
      });
      await validate('gaming');
      const second = path.join(path.dirname(video), 'second.mkv');
      // Autre fichier (empreinte différente) : même contenu, octet final changé.
      copyFileSync(video, second);
      writeFileSync(second, Buffer.concat([readFileSync(second), Buffer.from([0])]));
      const { clip: clip2 } = await acceptedClip(second);
      const styled = await createProject(clip2.id);
      expect(styled.status, JSON.stringify(styled.body)).toBe(201);
      expect(styled.body.document.captions.style).toMatchObject({ font: 'Inter', uppercase: true });
      // Le mode indiqué par la proposition elle-même (« fidèle ») prime sur le style.
      expect(styled.body.document.mode).toBe('fidele');
      const s = (await call('GET', `/api/clip-projects/${styled.body.project.id}/style`)).body;
      expect(s).toMatchObject({
        applied: true,
        profileId: 'gaming',
        version: 1,
        contentType: 'gaming',
        values: { hints: { cutsPerMinute: 14 } },
      });
    });

    it('adaptation au passage : l’extrait Just Chatting d’un stream reçoit le profil Just Chatting', async () => {
      const video = await setup();
      for (const [id, font] of [
        ['gaming', 'Montserrat ExtraBold'],
        ['just_chatting', 'Inter'],
      ] as const) {
        await call('PUT', `/api/style-profiles/${id}/draft`, {
          requestId: randomUUID(),
          baseVersion: 0,
          set: { 'sous_titres.font': font },
        });
        await validate(id);
      }
      const { rec, clip } = await acceptedClip(video);
      // Correction du créateur : tout le stream est Just Chatting.
      await call('POST', `/api/recordings/${rec.id}/content-types/detect`, {});
      await services.runner.idle();
      const dur = (await call('GET', `/api/recordings/${rec.id}/content-types`)).body.durationMs;
      await call('PUT', `/api/recordings/${rec.id}/content-types`, {
        requestId: randomUUID(),
        segments: [{ startMs: 0, endMs: dur, type: 'just_chatting' }],
      });
      const p = await createProject(clip.id);
      expect(p.body.document.captions.style.font).toBe('Inter');
      expect(
        (await call('GET', `/api/clip-projects/${p.body.project.id}/style`)).body,
      ).toMatchObject({
        profileId: 'just_chatting',
        contentType: 'just_chatting',
      });
    });

    it('profils par jeu : un stream Valorant reçoit le profil Valorant, jamais celui de Fortnite', async () => {
      const video = await setup();
      for (const [id, font] of [
        ['gaming', 'Montserrat ExtraBold'],
        ['fortnite', 'Inter'],
      ] as const) {
        await call('PUT', `/api/style-profiles/${id}/draft`, {
          requestId: randomUUID(),
          baseVersion: 0,
          set: { 'sous_titres.font': font },
        });
        await validate(id);
      }
      const { clip, rec } = await acceptedClip(video);
      db.prepare(`UPDATE recordings SET game_id = 'valorant' WHERE id = ?`).run(rec.id);
      // Seul Fortnite est validé parmi les jeux : le profil Gaming général s'applique.
      const p1 = await createProject(clip.id);
      expect(p1.body.document.captions.style.font).toBe('Montserrat ExtraBold');
      expect(
        (await call('GET', `/api/clip-projects/${p1.body.project.id}/style`)).body,
      ).toMatchObject({ profileId: 'gaming' });
      // Profil de jeu personnalisé : vérifié (jeu existant, passages de jeu seulement).
      expect(
        (await call('POST', '/api/style-profiles', { name: 'X', gameId: 'inconnu' })).status,
      ).toBe(400);
      expect(
        (
          await call('POST', '/api/style-profiles', {
            name: 'X',
            gameId: 'valorant',
            contentTypes: ['podcast'],
          })
        ).status,
      ).toBe(400);
      const custom = await call('POST', '/api/style-profiles', {
        name: 'Valorant (ranked)',
        gameId: 'valorant',
      });
      expect(custom.status).toBe(201);
      expect(custom.body.profile).toMatchObject({ gameId: 'valorant', contentTypes: ['gaming'] });
    });

    it('apprentissage depuis l’éditeur : décisions du créateur proposées dans un brouillon, version validée intacte', async () => {
      const video = await setup();
      await call('PUT', '/api/style-profiles/gaming/draft', {
        requestId: randomUUID(),
        baseVersion: 0,
        set: { 'rythme.cutsPerMinute': 2 },
      });
      await validate('gaming');
      const { clip } = await acceptedClip(video);
      const project = (await createProject(clip.id)).body.project.id;
      // Aucune modification : rien à apprendre de l'éditeur (seulement la valeur manuelle).
      expect((await learn('gaming')).body.error.code).toBe('NOT_READY');
      const e = await call('POST', `/api/clip-projects/${project}/edits`, {
        requestId: randomUUID(),
        base: { version: 1 },
        kind: 'do',
        ops: [{ type: 'setCaptionsConfig', style: { uppercase: true, sizePx: 90 } }],
      });
      expect(e.status, JSON.stringify(e.body)).toBe(200);
      const l = await learn('gaming');
      expect(l.status, JSON.stringify(l.body)).toBe(200);
      expect(l.body.draft.features['sous_titres.uppercase']).toMatchObject({
        value: true,
        origin: 'learned',
        sources: ['editor'],
      });
      expect(l.body.draft.features['sous_titres.sizePx'].value).toBe(90);
      // La valeur manuelle validée n'est pas remplacée par l'observation de l'éditeur.
      expect(l.body.draft.features['rythme.cutsPerMinute']).toMatchObject({
        value: 2,
        origin: 'manual',
      });
      expect(l.body.draft.evidence).toMatchObject({ projects: [project] });
      expect(l.body.draft.evidence.changedByCreator['sous_titres.uppercase']).toBe(1);
      expect(l.body.profile.activeVersion).toBe(1);
      expect(l.body.active.features['sous_titres.uppercase']).toBeUndefined();
    });

    it('bibliothèque : durée et dimensions lues à l’import ; miniature JPEG locale, en cache, régénérée si effacée', async () => {
      await setup();
      const before = sha(reference);
      const r = await importRef({ kind: 'edited', path: reference, profileId: 'gaming' });
      expect(r.body.reference).toMatchObject({ durationMs: 12_000, width: 180, height: 320 });
      const id = r.body.reference.id;
      const UI = { host: '127.0.0.1:5173', 'sec-fetch-site': 'same-origin' };
      const get = () =>
        app.inject({ method: 'GET', url: `/api/style-references/${id}/thumbnail`, headers: UI });
      const t = await get();
      expect(t.statusCode, t.body).toBe(200);
      expect(t.headers['content-type']).toBe('image/jpeg');
      expect(t.headers['x-content-type-options']).toBe('nosniff');
      expect(t.rawPayload.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8])); // JPEG
      const cached = path.join(config.paths.processing, 'style-references');
      const files = readdirSync(cached);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(new RegExp(`^${id}-[0-9a-f]{16}-t1\\.jpg$`, 'u'));
      // Image de 180×320 : largeur conservée (≤ 360 px), proportions intactes.
      const probe = execFileSync(FFPROBE, [
        ...['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height'],
        ...['-of', 'csv=p=0', path.join(cached, files[0]!)],
      ]).toString();
      expect(probe.trim()).toBe('180,320');
      // Effacée par le nettoyage : recréée à la demande.
      rmSync(path.join(cached, files[0]!));
      expect((await get()).statusCode).toBe(200);
      // Requête d'une autre origine : refusée (mêmes protections que les médias de l'éditeur).
      const cross = await app.inject({
        method: 'GET',
        url: `/api/style-references/${id}/thumbnail`,
        headers: { ...UI, 'sec-fetch-site': 'cross-site' },
      });
      expect(cross.statusCode).toBe(403);
      expect(sha(reference)).toBe(before);
    });

    it('référence d’avant la migration 15 (durée inconnue) : complétée par sa prochaine analyse', async () => {
      await setup();
      const r = await importRef({ kind: 'edited', path: reference });
      const id = r.body.reference.id;
      db.prepare(
        'UPDATE style_references SET duration_ms = NULL, width = NULL, height = NULL WHERE id = ?',
      ).run(id);
      expect((await call('GET', `/api/style-references/${id}`)).body.reference).toMatchObject({
        durationMs: null,
        width: null,
      });
      const a = await analyze(id);
      expect(a).toMatchObject({ durationMs: 12_000, width: 180, height: 320 });
    });

    it('miniature : fichier de référence introuvable → 404 explicite, rien d’inventé', async () => {
      await setup();
      const r = await importRef({ kind: 'edited', path: reference });
      // Copie gérée effacée hors de l'application : signalée, jamais remplacée en silence.
      for (const f of managedFiles())
        rmSync(path.join(config.paths.storage, 'style-references', f));
      const t = await app.inject({
        method: 'GET',
        url: `/api/style-references/${r.body.reference.id}/thumbnail`,
        headers: { host: '127.0.0.1:5173', 'sec-fetch-site': 'same-origin' },
      });
      expect(t.statusCode).toBe(404);
      expect(t.json().error.code).toBe('MEDIA_NOT_FOUND');
    });

    it('suppression d’une référence : ses copies gérées et sa miniature disparaissent, l’original est intact', async () => {
      await setup();
      const before = sha(pairEdited);
      const rawBefore = sha(raw);
      const r = await importRef({ kind: 'pair', path: pairEdited, rawPath: raw });
      const id = r.body.reference.id;
      const thumb = await app.inject({
        method: 'GET',
        url: `/api/style-references/${id}/thumbnail`,
        headers: UI,
      });
      expect(thumb.statusCode).toBe(200);
      expect(managedFiles()).toHaveLength(2);
      expect((await call('DELETE', `/api/style-references/${id}`)).status).toBe(204);
      expect((await call('GET', `/api/style-references/${id}`)).status).toBe(404);
      expect(managedFiles()).toEqual([]);
      expect(readdirSync(path.join(config.paths.processing, 'style-references'))).toEqual([]);
      expect(sha(pairEdited)).toBe(before);
      expect(sha(raw)).toBe(rawBefore);
    });

    it('vidéo montée téléversée : copie gérée identique octet pour octet, aucun chemin exposé, original intact', async () => {
      await setup();
      const before = sha(reference);
      const r = await upload(reference, { profileId: 'gaming' });
      expect(r.status).toBe(201);
      const id = r.body.reference.id;
      expect(r.body.reference).toMatchObject({
        storage: 'managed',
        sizeBytes: readFileSync(reference).length,
        raw: null,
        kind: 'edited',
        profileId: 'gaming',
        status: 'pending',
      });
      expect(JSON.stringify(r.body)).not.toContain(config.paths.storage);
      expect(managedFiles()).toEqual([`${id.slice(0, 2)}/${id}-edited.mp4`]);
      const copy = path.join(config.paths.storage, 'style-references', managedFiles()[0]!);
      expect(sha(copy)).toBe(before);
      expect(sha(reference)).toBe(before);
      // En base : chemin RELATIF au stockage (le dossier peut être déplacé).
      const row = db
        .prepare('SELECT source_path, source_storage FROM style_references WHERE id = ?')
        .get(id);
      expect(row).toEqual({
        source_path: `style-references/${managedFiles()[0]}`,
        source_storage: 'managed',
      });
    });

    it('vidéo brute facultative : associée plus tard (extrait seulement), remplacée, retirée sans toucher la référence', async () => {
      await setup();
      const rawBefore = sha(raw);
      const r = await upload(pairEdited, { profileId: 'gaming' });
      const id = r.body.reference.id;
      const solo = await analyze(id);
      expect(solo).toMatchObject({ status: 'analyzed', kind: 'edited', raw: null });
      expect(solo.analysis.pair).toBeNull();

      // Extrait [3 s, 30 s[ du brut (44 s) : seul ce passage est conservé.
      const a = await attachRaw(id, raw, { startMs: 3000, endMs: 30_000 });
      expect(a.status, JSON.stringify(a.body)).toBe(200);
      expect(a.body.reference).toMatchObject({
        kind: 'pair',
        status: 'pending',
        raw: { fileName: 'brut.mkv', storage: 'managed', offsetMs: 3000, durationMs: 27_000 },
      });
      const files = managedFiles();
      expect(files).toHaveLength(2);
      const rawRel = files.find((f) => f.includes('-raw-'))!;
      const rawCopy = path.join(config.paths.storage, 'style-references', rawRel);
      const dur = Number(
        execFileSync(FFPROBE, [
          ...['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', rawCopy],
        ])
          .toString()
          .trim(),
      );
      expect(dur).toBeGreaterThan(26);
      expect(dur).toBeLessThan(31);
      expect(a.body.reference.raw.sizeBytes).toBeLessThan(readFileSync(raw).length);
      // Les deux vidéos disponibles : comparaison locale (plans retrouvés dans l'extrait).
      const paired = await analyze(id);
      expect(paired.status, JSON.stringify(paired.error)).toBe('analyzed');
      expect(paired.analysis.pair).toMatchObject({
        totalShots: 3,
        alignedShots: 3,
        reliable: true,
      });

      // Espace occupé : copies gérées seulement.
      const u = (await call('GET', '/api/style-references/storage')).body;
      expect(u).toMatchObject({
        editedBytes: readFileSync(pairEdited).length,
        rawBytes: a.body.reference.raw.sizeBytes,
        managedReferences: 1,
        externalReferences: 0,
        maxUploadBytes: 8192 * 1024 * 1024,
      });
      expect(u.totalBytes).toBe(u.editedBytes + u.rawBytes);
      expect(u.freeBytes).toBeGreaterThan(0);

      // Remplacement par le fichier entier : l'ancienne copie brute est supprimée.
      const full = await attachRaw(id, raw);
      expect(full.body.reference.raw).toMatchObject({
        offsetMs: null,
        durationMs: null,
        sizeBytes: readFileSync(raw).length,
      });
      expect(managedFiles()).toHaveLength(2);
      expect(managedFiles()).not.toContain(rawRel);

      // Retrait du brut : la référence montée et sa copie restent.
      const removeRaw = async () => {
        const res = await app.inject({
          method: 'DELETE',
          url: `/api/style-references/${id}/raw`,
          headers: UI,
        });
        return { status: res.statusCode, body: res.json() as Json };
      };
      const rm = await removeRaw();
      expect(rm.status).toBe(200);
      expect(rm.body.reference).toMatchObject({
        kind: 'edited',
        raw: null,
        rawFileName: null,
        status: 'pending',
      });
      expect(managedFiles()).toEqual([`${id.slice(0, 2)}/${id}-edited.mp4`]);
      expect((await removeRaw()).status).toBe(404);
      expect(sha(raw)).toBe(rawBefore);
      expect((await analyze(id)).analysis.pair).toBeNull();
    });

    it('analyse en cours : brut et suppression refusés (les fichiers sont en lecture)', async () => {
      await setup();
      const r = await upload(pairEdited);
      const id = r.body.reference.id;
      db.prepare("UPDATE style_references SET status = 'analyzing' WHERE id = ?").run(id);
      expect((await attachRaw(id, raw)).body.error.code).toBe('CONFLICT');
      expect((await call('DELETE', `/api/style-references/${id}`)).body.error.code).toBe(
        'CONFLICT',
      );
      expect(managedFiles()).toHaveLength(1);
    });

    it('référence importée par chemin AVANT la migration 16 : toujours analysée et affichée ; son fichier n’est jamais supprimé', async () => {
      await setup();
      const before = sha(reference);
      const id = randomUUID();
      const { fingerprintFile } = await import('@acs/media');
      services.style.repo.insertReference({
        id,
        kind: 'edited',
        label: 'ancienne',
        sourcePath: reference,
        fileName: path.basename(reference),
        fingerprint: (await fingerprintFile(reference)).hash,
        rawPath: null,
        rawFileName: null,
        rawFingerprint: null,
        contentType: null,
        profileId: 'gaming',
        durationMs: null,
        width: null,
        height: null,
      });
      expect((await call('GET', `/api/style-references/${id}`)).body.reference).toMatchObject({
        storage: 'external',
        sizeBytes: null,
      });
      expect((await analyze(id)).status).toBe('analyzed');
      const thumb = await app.inject({
        method: 'GET',
        url: `/api/style-references/${id}/thumbnail`,
        headers: UI,
      });
      expect(thumb.statusCode).toBe(200);
      expect((await call('GET', '/api/style-references/storage')).body).toMatchObject({
        totalBytes: 0,
        externalReferences: 1,
      });
      // Même fichier téléversé ensuite : dédupliqué (la fiche existante est renvoyée).
      expect((await upload(reference)).body).toMatchObject({
        created: false,
        reference: { id },
      });
      expect((await call('DELETE', `/api/style-references/${id}`)).status).toBe(204);
      expect(existsSync(reference)).toBe(true);
      expect(sha(reference)).toBe(before);
      expect(managedFiles()).toEqual([]);
    });
  },
);
