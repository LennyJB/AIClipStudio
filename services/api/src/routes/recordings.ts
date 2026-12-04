import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { listGameProfileIds } from '@acs/editorial';
import { AppError, TrackRoleSchema } from '@acs/shared';
import type { AppContext } from '../context';
import { MediaAccess } from '../clips/media-access';
import { fileNameOf, filterPickedPaths } from '../recordings/file-picker';
import { RETRYABLE_JOB_TYPES } from '../jobs/runner';
import { importRecording } from '../recordings/import';
import { TRACK_PREVIEW_MS, tracksOverview } from '../recordings/tracks-overview';
import { openServableFile } from '../review/servable-file';
import { sendWav } from '../review/send-wav';
import { JobRepository, RecordingRepository } from '../recordings/repository';
import type { Services } from '../services';
import { parse } from './validation';

const ImportBody = z
  .object({
    path: z.string().trim().min(1).max(4096),
    gameId: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .optional(),
    trackRoles: z.array(TrackRoleSchema).min(1).max(16).optional(),
  })
  .strict();

const RolesBody = z.object({ roles: z.array(TrackRoleSchema).min(1).max(16) }).strict();
const StemsBody = z
  .object({ srcStartMs: z.number().int().nonnegative(), srcEndMs: z.number().int().positive() })
  .strict()
  .refine((b) => b.srcEndMs > b.srcStartMs, 'srcEndMs doit être supérieur à srcStartMs');
const IdParams = z.object({ id: z.uuid() });
const RemovalBody = z.object({ confirmFileName: z.string().min(1).max(512) }).strict();
const VoicesBody = z.object({ transcribeVoices: z.boolean() }).strict();
const TrackParams = z.object({ id: z.uuid(), audioIndex: z.coerce.number().int().min(0).max(63) });
const PreviewBody = z.object({ startMs: z.number().int().nonnegative() }).strict();
const PreviewQuery = z.object({ startMs: z.coerce.number().int().nonnegative() }).strict();
const JOB_STATUSES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'interrupted',
  'cancelled',
] as const;
const JobsQuery = z
  .object({
    status: z
      .string()
      .optional()
      .transform((v) => (v ? v.split(',').filter(Boolean) : undefined))
      .pipe(z.array(z.enum(JOB_STATUSES)).max(6).optional()),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
const AnyIdParams = z.object({ id: z.string().min(1).max(64) });

export function registerRecordingRoutes(app: FastifyInstance, ctx: AppContext, services: Services) {
  const recordings = new RecordingRepository(ctx.db);
  const jobs = new JobRepository(ctx.db);
  const { runner, derivatives, filePicker, transcriptions, sourceLocations } = services;
  /**
   * Ajoute l'emplacement de l'original (disque local ou dossier synchronisé en ligne) : un
   * original « en ligne uniquement » rend toute lecture très lente, l'interface le signale.
   */
  const located = async <T extends { sourcePath: string }>(r: T) => ({
    ...r,
    sourceLocation: await sourceLocations.locate(r.sourcePath),
  });
  // Mêmes contrôles que l'accès aux médias de l'éditeur : seule l'interface locale (et non une
  // page web quelconque ouverte dans le navigateur) peut ouvrir une fenêtre sur le bureau.
  const access = new MediaAccess(ctx.config.editor);

  const getOr404 = (id: string) => {
    const rec = recordings.get(id);
    // Un enregistrement retiré est masqué partout (réimporter le fichier le rétablit).
    if (!rec || rec.removedAt) throw new AppError('NOT_FOUND', 'Enregistrement introuvable');
    return rec;
  };
  const statusCode = (status: 'ready' | 'pending') => (status === 'ready' ? 200 : 202);

  app.get('/api/games', async () => ({
    games: await listGameProfileIds(ctx.config.paths.profiles),
  }));

  app.post('/api/recordings', async (req, reply) => {
    const body = parse(ImportBody, req.body);
    const result = await importRecording({ ...ctx, log: req.log }, body);
    return reply
      .status(result.created ? 201 : 200)
      .send({ ...result, recording: await located(result.recording) });
  });

  app.get('/api/recordings', async () => ({
    recordings: await Promise.all(recordings.list().map(located)),
  }));

  /**
   * Ouvre l'explorateur NATIF de Windows (sélection multiple de vidéos) et renvoie les fichiers
   * choisis, sans rien importer : l'interface importe ensuite chacun d'eux, avec sa progression.
   * `cancelled` : fenêtre fermée sans choix. Corps JSON obligatoire (`{}`).
   */
  app.post('/api/recordings/pick-files', async (req) => {
    access.checkTokenRequest(req);
    const picked = await filePicker.pickVideos();
    const { accepted, rejected } = filterPickedPaths(picked);
    return {
      cancelled: picked.length === 0,
      files: accepted.map((p) => ({ path: p, fileName: fileNameOf(p) })),
      rejected,
    };
  });

  app.get('/api/recordings/:id', async (req) => {
    const { id } = parse(IdParams, req.params);
    return {
      recording: await located(getOr404(id)),
      derivatives: derivatives.repo.listForRecording(id),
      jobs: jobs.listForRecording(id),
    };
  });

  app.patch('/api/recordings/:id/tracks', async (req) => {
    const { id } = parse(IdParams, req.params);
    const { roles } = parse(RolesBody, req.body);
    const rec = getOr404(id);
    if (roles.length !== rec.audioTracks.length) {
      throw new AppError('VALIDATION_FAILED', `${rec.audioTracks.length} rôle(s) attendu(s)`);
    }
    recordings.updateRoles(id, roles);
    return { recording: getOr404(id) };
  });

  /**
   * Pistes et leur vérification : rôle et provenance (confirmé ou déduit), usage d'après les
   * rôles actuels (transcription, montage), transcriptions existantes et pistes restant à
   * transcrire. Corriger un rôle n'invalide aucune transcription (liées à la piste).
   */
  app.get('/api/recordings/:id/tracks', async (req) => {
    const { id } = parse(IdParams, req.params);
    const rec = getOr404(id);
    const measures = services.speech.latest(id);
    const measuring = services.speech.active(id);
    const tracks = tracksOverview(rec.audioTracks, transcriptions.repo.listForRecording(id)).map(
      (t) => ({
        ...t,
        speech: measures.get(t.audioIndex) ?? null,
        speechJob: measuring.get(t.audioIndex) ?? null,
      }),
    );
    return {
      tracks,
      toTranscribe: tracks.filter((t) => t.needsTranscription).map((t) => t.audioIndex),
      unconfirmed: tracks.filter((t) => !t.confirmed).map((t) => t.audioIndex),
    };
  });

  /**
   * Le créateur déclare (ou retire) des voix de joueurs à transcrire sur une piste « Jeu ».
   * Jamais automatique : la mesure de parole n'est qu'une aide à la décision.
   */
  app.patch('/api/recordings/:id/tracks/:audioIndex/voices', async (req) => {
    const { id, audioIndex } = parse(TrackParams, req.params);
    const { transcribeVoices } = parse(VoicesBody, req.body);
    getOr404(id);
    recordings.setTranscribeVoices(id, audioIndex, transcribeVoices);
    req.log.info({ recordingId: id, audioIndex, transcribeVoices }, 'Voix de joueurs (piste Jeu)');
    return { recording: getOr404(id) };
  });

  /**
   * Mesure de parole d'une piste (12 extraits de 20 s, détecteur local) : aide à la décision,
   * jamais une décision. 202 : traitement lancé (ou rejoint).
   */
  app.post('/api/recordings/:id/tracks/:audioIndex/speech', async (req, reply) => {
    const { id, audioIndex } = parse(TrackParams, req.params);
    getOr404(id);
    const res = services.speech.request(id, audioIndex);
    return reply.status(202).send(res);
  });

  /** Fenêtre d'écoute d'une piste : 30 s à partir de `startMs`, bornée à l'enregistrement. */
  const previewWindow = (id: string, startMs: number) => {
    const rec = getOr404(id);
    const durationMs = rec.durationSec === null ? null : Math.round(rec.durationSec * 1000);
    const start = durationMs === null ? startMs : Math.min(startMs, Math.max(0, durationMs - 1000));
    const end = Math.min(durationMs ?? Number.MAX_SAFE_INTEGER, start + TRACK_PREVIEW_MS);
    return { startMs: start, endMs: end };
  };

  /**
   * Prépare l'extrait d'écoute d'UNE piste (vérifier son rôle avant de le confirmer) : 200 prêt,
   * 202 en cours. Extraction locale depuis l'original en lecture seule ; rien n'est transmis.
   */
  app.post('/api/recordings/:id/tracks/:audioIndex/preview', async (req, reply) => {
    const { id, audioIndex } = parse(TrackParams, req.params);
    const { startMs } = parse(PreviewBody, req.body);
    const window = previewWindow(id, startMs);
    const res = derivatives.requestPreviewAudio(id, window, audioIndex);
    const d = res.audio[0];
    if (res.status === 'ready' && d) {
      return reply.status(200).send({ status: 'ready', durationMs: d.durationMs, ...window });
    }
    return reply.status(202).send({ status: 'pending', job: res.jobs[0] ?? null, ...window });
  });

  /** Lecture de l'extrait préparé (chemin lu en base et vérifié, jamais fourni par le client). */
  app.get('/api/recordings/:id/tracks/:audioIndex/preview', async (req, reply) => {
    const { id, audioIndex } = parse(TrackParams, req.params);
    const { startMs } = parse(PreviewQuery, req.query);
    const d = derivatives.findPreviewAudio(id, previewWindow(id, startMs), audioIndex);
    if (!d) throw new AppError('NOT_READY', 'Extrait d’écoute pas encore prêt : préparez-le');
    const file = await openServableFile(
      derivatives.abs(d.relPath),
      ctx.config.paths.processing,
      '.wav',
    );
    return sendWav(req, reply, file);
  });

  /**
   * Retrait : ce qui sera effacé, ce qui est conservé, et ce qui l'empêche maintenant (traitement
   * en cours, rendu, éditeur ouvert). Ne modifie rien.
   */
  app.get('/api/recordings/:id/removal', async (req) => {
    const { id } = parse(IdParams, req.params);
    return services.removal.preview(id);
  });

  /**
   * Retire l'enregistrement : `confirmFileName` doit être exactement son nom de fichier
   * (confirmation explicite). L'original et les exports ne sont jamais touchés.
   */
  app.post('/api/recordings/:id/removal', async (req) => {
    const { id } = parse(IdParams, req.params);
    const { confirmFileName } = parse(RemovalBody, req.body ?? {});
    return services.removal.remove(id, confirmFileName);
  });

  /** WAV 16 kHz mono pour Whisper (tout l'enregistrement). 200 si prêt, 202 si en préparation. */
  app.post('/api/recordings/:id/transcription-audio', async (req, reply) => {
    const { id } = parse(IdParams, req.params);
    const res = derivatives.requestTranscriptionAudio(id);
    return reply.status(statusCode(res.status)).send(res);
  });

  /** Pistes de montage 48 kHz stéréo autour d'un clip (fenêtre élargie et alignée). */
  app.post('/api/recordings/:id/audio-stems', async (req, reply) => {
    const { id } = parse(IdParams, req.params);
    const { srcStartMs, srcEndMs } = parse(StemsBody, req.body);
    const res = derivatives.requestAudioStems(id, srcStartMs, srcEndMs);
    return reply.status(statusCode(res.status)).send(res);
  });

  app.post('/api/derivatives/:id/waveform', async (req, reply) => {
    const { id } = parse(AnyIdParams, req.params);
    const res = derivatives.requestWaveform(id);
    return reply.status(statusCode(res.status)).send(res);
  });

  /**
   * Centre des traitements : traitements actifs puis récents, tous enregistrements confondus,
   * avec leur progression détaillée persistée. `retryable` : relance sûre depuis l'interface.
   */
  app.get('/api/jobs', async (req) => {
    const q = parse(JobsQuery, req.query);
    return {
      jobs: jobs
        .listRecent({ ...(q.status ? { statuses: q.status } : {}), limit: q.limit })
        .map((j) => ({ ...j, retryable: RETRYABLE_JOB_TYPES.includes(j.type) })),
      running: runner.running(),
    };
  });

  /** Relance d'un traitement échoué, annulé ou interrompu (reprise au point de contrôle). */
  app.post('/api/jobs/:id/retry', async (req, reply) => {
    const { id } = parse(IdParams, req.params);
    const res = runner.retry(id);
    return reply.status(res.created ? 202 : 200).send(res);
  });

  app.get('/api/jobs/:id', async (req) => {
    const { id } = parse(IdParams, req.params);
    const job = jobs.get(id);
    if (!job) throw new AppError('NOT_FOUND', 'Traitement introuvable');
    return { job };
  });

  app.post('/api/jobs/:id/cancel', async (req) => {
    const { id } = parse(IdParams, req.params);
    return { job: runner.cancel(id) };
  });
}
