/**
 * Export brut d'une proposition acceptée : MP4 au format d'origine (16:9), vidéo copiée sans
 * ré-encodage, une seule piste son mixée. Pour le créateur qui monte lui-même ensuite.
 *
 * Règles reprises du rendu :
 *  - seulement une proposition ACCEPTÉE (revérifié au moment de l'export) ;
 *  - son : seulement les pistes autorisées par la décision d'audio exporté (consentements et
 *    déclarations), revérifiée au moment de l'export ; aucune piste autorisée ⇒ refus ;
 *  - l'original n'est jamais modifié (empreinte vérifiée avant lecture) ;
 *  - fichier écrit sous storage/exports/brut/, chemin jamais pris dans la requête.
 *
 * Aucune migration : l'export est un traitement (`export_raw_clip`) dont le résultat (fichier,
 * empreinte, bornes réelles) est conservé dans la table des traitements.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { exportRawClip, fingerprintFile } from '@acs/media';
import { AppError } from '@acs/shared';
import type { ProposalDto } from '../analysis/proposals';
import { ProposalRepository } from '../analysis/proposals';
import type { AppContext } from '../context';
import type { JobHandler, JobHandlerContext, JobRunner } from '../jobs/runner';
import { JobRepository, RecordingRepository, type JobDto } from '../recordings/repository';
import { openServableFile, type OpenedFile } from '../review/servable-file';
import { toAbs, toRel } from '../storage/paths';
import type { ExportAudioService } from './export-audio';
import type { DecisionGuard } from './guard';
import { slugify } from './naming';

export const RawExportBodySchema = z
  .object({
    /** Marge ajoutée avant / après les bornes de la proposition (ms). */
    marginBeforeMs: z.number().int().min(0).max(60_000).default(0),
    marginAfterMs: z.number().int().min(0).max(60_000).default(0),
  })
  .strict();

const JobParams = z
  .object({
    proposalId: z.string().min(1),
    startMs: z.number().int().min(0),
    endMs: z.number().int().positive(),
    audioIndexes: z.array(z.number().int().min(0)).min(1),
  })
  .strict();

export interface RawExportResult {
  fileName: string;
  relPath: string;
  sizeBytes: number;
  sha256: string;
  requestedStartMs: number;
  actualStartMs: number;
  endMs: number;
  durationMs: number;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  audioIndexes: number[];
}

export interface RawExportView {
  jobId: string;
  status: JobDto['status'];
  progress: number;
  startMs: number;
  endMs: number;
  result: RawExportResult | null;
  error: JobDto['error'];
  createdAt: string;
  downloadUrl: string | null;
}

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

export class RawExportService {
  private readonly proposals: ProposalRepository;
  private readonly recordings: RecordingRepository;
  private readonly jobRepo: JobRepository;

  constructor(
    private readonly ctx: AppContext,
    private readonly runnerRef: () => JobRunner,
    private readonly guard: DecisionGuard,
    private readonly exportAudio: ExportAudioService,
  ) {
    this.proposals = new ProposalRepository(ctx.db);
    this.recordings = new RecordingRepository(ctx.db);
    this.jobRepo = new JobRepository(ctx.db);
  }

  private get dir() {
    return path.join(this.ctx.config.paths.exports, 'brut');
  }

  private proposal(id: string): ProposalDto {
    const p = this.proposals.getProposal(id);
    if (!p) throw new AppError('NOT_FOUND', 'Proposition introuvable');
    return p;
  }

  private recording(id: string) {
    const r = this.recordings.get(id);
    if (!r) throw new AppError('NOT_FOUND', 'Enregistrement introuvable');
    return r;
  }

  /** Pistes autorisées à l'export (décision courante) ; aucune ⇒ refus explicite. */
  private allowedAudio(recordingId: string): number[] {
    const d = this.exportAudio.decisionFor(this.recording(recordingId));
    const idx = d.selected.map((t) => t.audioIndex).sort((a, b) => a - b);
    if (!idx.length) {
      throw new AppError(
        'EXPORT_CONSENT_REQUIRED',
        'Aucune piste audio autorisée à l’export : déclarez la composition des pistes ou donnez les accords nécessaires',
        { details: { missing: d.missing } },
      );
    }
    return idx;
  }

  private toView(j: JobDto): RawExportView {
    const p = JobParams.parse(j.params);
    const result = j.status === 'succeeded' ? (j.result as RawExportResult) : null;
    return {
      jobId: j.id,
      status: j.status,
      progress: j.progress,
      startMs: p.startMs,
      endMs: p.endMs,
      result,
      error: j.error,
      createdAt: j.createdAt,
      downloadUrl: result ? `/api/raw-exports/${j.id}/download` : null,
    };
  }

  private jobs(proposalId: string): JobDto[] {
    const rows = this.ctx.db
      .prepare(
        `SELECT id FROM jobs WHERE type = 'export_raw_clip'
           AND json_extract(params_json, '$.proposalId') = ? ORDER BY created_at DESC, rowid DESC`,
      )
      .all(proposalId) as { id: string }[];
    return rows.map((r) => this.jobRepo.get(r.id)).filter((j): j is JobDto => j !== null);
  }

  list(proposalId: string): RawExportView[] {
    this.proposal(proposalId);
    return this.jobs(proposalId).map((j) => this.toView(j));
  }

  /**
   * Demande un export. Même extrait, mêmes pistes, déjà exporté (fichier présent) : réutilisé.
   */
  async request(
    proposalId: string,
    body: unknown,
  ): Promise<{ export: RawExportView; reused: boolean }> {
    const b = RawExportBodySchema.safeParse(body ?? {});
    if (!b.success) {
      throw new AppError('VALIDATION_FAILED', 'Requête invalide', {
        details: b.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const p = this.proposal(proposalId);
    this.guard.assertAccepted(p.id);
    const rec = this.recording(p.recordingId);
    const audioIndexes = this.allowedAudio(rec.id);
    const durationMs = rec.durationSec === null ? null : Math.round(rec.durationSec * 1000);
    const startMs = Math.max(0, p.srcStartMs - b.data.marginBeforeMs);
    const endMs =
      durationMs === null
        ? p.srcEndMs + b.data.marginAfterMs
        : Math.min(durationMs, p.srcEndMs + b.data.marginAfterMs);
    const params = { proposalId: p.id, startMs, endMs, audioIndexes };
    const same = this.jobs(p.id).find(
      (j) => JSON.stringify(JobParams.parse(j.params)) === JSON.stringify(params),
    );
    if (same && (same.status === 'queued' || same.status === 'running')) {
      return { export: this.toView(same), reused: true };
    }
    if (same?.status === 'succeeded') {
      const r = same.result as RawExportResult;
      const ok = await stat(toAbs(this.ctx.config.paths.storage, r.relPath)).then(
        (s) => s.size === r.sizeBytes,
        () => false,
      );
      if (ok) return { export: this.toView(same), reused: true };
    }
    const { job } = this.runnerRef().enqueue({
      type: 'export_raw_clip',
      lane: 'heavy',
      targetKey: `raw_export:${p.id}:${startMs}:${endMs}:${audioIndexes.join(',')}`,
      recordingId: rec.id,
      params,
    });
    return { export: this.toView(job), reused: false };
  }

  handlers(): { export_raw_clip: JobHandler } {
    return { export_raw_clip: (job, hctx) => this.runJob(job, hctx) };
  }

  private async runJob(
    job: JobDto,
    { signal, reportProgress }: JobHandlerContext,
  ): Promise<RawExportResult> {
    const params = JobParams.parse(job.params);
    const p = this.proposal(params.proposalId);
    // Revérifié au moment de l'export : décision et consentements ont pu changer entre-temps.
    this.guard.assertAccepted(p.id);
    const allowed = this.allowedAudio(p.recordingId);
    if (params.audioIndexes.some((a) => !allowed.includes(a))) {
      throw new AppError(
        'EXPORT_CONSENT_REQUIRED',
        'Les pistes autorisées ont changé depuis la demande : relancez l’export',
      );
    }
    const src = this.recordings.getSource(p.recordingId);
    if (!src) throw new AppError('NOT_FOUND', 'Enregistrement introuvable');
    let fp: string;
    try {
      fp = (await fingerprintFile(src.sourcePath)).hash;
    } catch (cause) {
      throw new AppError('MEDIA_NOT_FOUND', 'Original introuvable : vérifiez son emplacement', {
        cause,
      });
    }
    if (fp !== src.fingerprint) {
      throw new AppError(
        'MEDIA_SOURCE_CHANGED',
        'L’original a été modifié depuis l’import : ré-importez-le',
      );
    }
    reportProgress(0.1);
    await mkdir(this.dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const fileName = `${day}_${slugify(p.title)}_${job.id.replace(/[^a-f0-9]/giu, '').slice(0, 8)}.mp4`;
    const out = path.join(this.dir, fileName);
    const r = await exportRawClip({
      ffmpegPath: this.ctx.config.tools.ffmpeg,
      ffprobePath: this.ctx.config.tools.ffprobe,
      inputPath: src.sourcePath,
      outputPath: out,
      allowedDir: this.dir,
      startMs: params.startMs,
      endMs: params.endMs,
      audioIndexes: params.audioIndexes,
      signal,
    });
    reportProgress(0.9);
    const size = (await stat(out)).size;
    const result: RawExportResult = {
      fileName,
      relPath: toRel(this.ctx.config.paths.storage, out),
      sizeBytes: size,
      sha256: await sha256File(out),
      requestedStartMs: params.startMs,
      actualStartMs: r.actualStartMs,
      endMs: r.endMs,
      durationMs: r.durationMs,
      width: r.width,
      height: r.height,
      videoCodec: r.videoCodec,
      audioIndexes: params.audioIndexes,
    };
    this.ctx.log.info({ jobId: job.id, proposalId: p.id, fileName }, 'Export brut terminé');
    return result;
  }

  /** Fichier d'un export réussi (chemin lu dans le résultat, jamais dans la requête). */
  async open(jobId: string): Promise<OpenedFile & { fileName: string }> {
    const j = this.jobRepo.get(jobId);
    if (!j || j.type !== 'export_raw_clip') throw new AppError('NOT_FOUND', 'Export introuvable');
    if (j.status !== 'succeeded') throw new AppError('NOT_READY', 'Export pas encore terminé');
    const r = j.result as RawExportResult;
    const f = await openServableFile(
      toAbs(this.ctx.config.paths.storage, r.relPath),
      this.dir,
      '.mp4',
    );
    if (f.size !== r.sizeBytes) {
      void f.handle.close();
      throw new AppError('NOT_FOUND', 'Fichier d’export modifié ou incomplet : relancez l’export');
    }
    return { ...f, fileName: r.fileName };
  }
}
