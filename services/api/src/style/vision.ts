/**
 * Analyse visuelle d'une référence de style par Claude (PR D). Voie PAYANTE, jamais automatique :
 *
 *  1. ESTIMATION (locale, gratuite, aucun appel réseau) : quelques images extraites de la vidéo
 *     montée, montrées au créateur EXACTEMENT telles qu'elles seraient envoyées, avec le coût
 *     estimé et le coût MAXIMAL (plafond garanti par `max_tokens`) ;
 *  2. ACCORD : le créateur confirme un plafond au moins égal au coût maximal (et au plus égal au
 *     plafond absolu de la configuration). Sans cet accord, rien ne part ;
 *  3. APPEL : une seule requête (aucune nouvelle tentative automatique), réponse validée par un
 *     schéma strict (`parseVisionReport`), coût réel calculé sur l'usage renvoyé et enregistré.
 *
 * Les images envoyées sont vérifiées (empreinte) entre l'estimation et l'appel, puis effacées.
 * Le résultat ne garde que des valeurs mesurées : aucune image, aucun texte des sous-titres.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  ModelCallError,
  PRICING_VERSION,
  costUsd,
  estimateTextTokens,
  imageTokens,
  pricingFor,
  type EditorialModel,
  type ModelRequest,
  type ModelUsage,
} from '@acs/editorial';
import { extractFrame, probeMedia } from '@acs/media';
import { AppError } from '@acs/shared';
import {
  VISION_JSON_SCHEMA,
  VISION_PROMPT_VERSION,
  VISION_SYSTEM_PROMPT,
  VisionReportError,
  parseVisionReport,
  visionObservation,
  visionSampleTimes,
  visionUserText,
  type StyleObservation,
  type VisionReport,
} from '@acs/style';
import type { AppContext } from '../context';
import type { JobHandler, JobHandlerContext, JobRunner } from '../jobs/runner';
import type { JobDto } from '../recordings/repository';
import type { StyleService } from './service';

/** Plus grand côté d'une image envoyée (px) : lisible pour des sous-titres, peu de jetons. */
export const VISION_FRAME_MAX_SIDE = 1024;
/** Sortie (réflexion comprise) au plus : plafond de la dépense de sortie. */
export const VISION_MAX_OUTPUT_TOKENS = 6000;
/** Sortie typique attendue (estimation affichée, pas le plafond). */
const TYPICAL_OUTPUT_TOKENS = 1500;
/** Marge sur l'estimation LOCALE des jetons d'entrée (le plafond reste garanti). */
const INPUT_MARGIN = 1.25;
/** Validité d'une estimation (ms) : passé ce délai, il faut la refaire. */
export const VISION_ESTIMATE_TTL_MS = 30 * 60_000;
const CALL_TIMEOUT_MS = 5 * 60_000;

interface EstimateFrame {
  label: string;
  atMs: number;
  file: string;
  sha256: string;
  sizeBytes: number;
  width: number;
  height: number;
}

interface Estimate {
  id: string;
  referenceId: string;
  fingerprint: string;
  dir: string;
  model: string;
  frames: EstimateFrame[];
  inputTokens: number;
  maxOutputTokens: number;
  estimateUsd: number;
  maxUsd: number;
  expiresAt: number;
}

export interface VisionEstimateDto {
  estimateId: string;
  referenceId: string;
  model: string;
  pricingVersion: string;
  frames: { label: string; atMs: number; width: number; height: number; sizeBytes: number }[];
  inputTokens: number;
  maxOutputTokens: number;
  estimateUsd: number;
  maxUsd: number;
  /** Plafond absolu de la configuration : un accord au-delà est refusé. */
  limitUsd: number;
  expiresAt: string;
  claudeConfigured: boolean;
}

export interface VisionRunDto {
  id: string;
  referenceId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  model: string;
  frames: number;
  estimateUsd: number;
  acceptedMaxUsd: number;
  costUsd: number | null;
  /** Valeurs mesurées (observation) : seulement après une réponse valide. */
  values: StyleObservation['values'] | null;
  error: { code: string; message: string } | null;
  createdAt: string;
  finishedAt: string | null;
}

const RunBody = z
  .object({
    requestId: z.string().uuid(),
    estimateId: z.string().uuid(),
    /** Plafond accepté par le créateur, en dollars. */
    acceptMaxUsd: z.number().positive().max(100),
    /** Le créateur a vu les images et accepte leur envoi à Claude (Anthropic). */
    consent: z.literal(true),
  })
  .strict();

const JobParams = z.object({ runId: z.string().uuid(), estimateId: z.string().uuid() }).strict();

interface RunRow {
  id: string;
  reference_id: string;
  request_id: string;
  status: VisionRunDto['status'];
  model: string;
  frames: number;
  estimate_usd: number;
  accepted_max_usd: number;
  cost_usd: number | null;
  result_json: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  finished_at: string | null;
}

const round4 = (v: number) => Math.round(v * 10_000) / 10_000;

/** Coût maximal garanti d'un appel : entrée (avec marge, au tarif d'écriture en cache) + sortie. */
export function visionCeilingUsd(model: string, inputTokens: number, maxOutput: number): number {
  const p = pricingFor(model);
  const inRate = Math.max(p.input, p.cacheWrite);
  return (Math.ceil(inputTokens * INPUT_MARGIN) * inRate + maxOutput * p.output) / 1_000_000;
}

export class StyleVisionService {
  private readonly estimates = new Map<string, Estimate>();
  /** Estimations utilisées par un appel en attente ou en cours (jamais effacées avant la fin). */
  private readonly reserved = new Set<string>();
  private readonly db: Database.Database;

  constructor(
    private readonly ctx: AppContext,
    private readonly runnerRef: () => JobRunner,
    private readonly style: StyleService,
    private readonly modelProvider: () => EditorialModel | null,
  ) {
    this.db = ctx.db;
    // Aucun appel ne peut être en cours après un redémarrage : jamais relancé automatiquement.
    this.db
      .prepare(
        `UPDATE style_reference_vision SET status = 'failed', error_code = 'INTERRUPTED',
           error_message = 'Interrompu par un redémarrage : relancez l’estimation si besoin.',
           finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE status IN ('queued','running')`,
      )
      .run();
  }

  private get config() {
    return this.ctx.config.styleReferences.vision;
  }

  private dirFor(estimateId: string) {
    return path.join(this.ctx.config.paths.processing, 'style-vision', estimateId);
  }

  /**
   * Estimation LOCALE : extrait les images, calcule les jetons et le coût. Aucun appel réseau
   * (pas même le comptage de jetons de l'API, qui enverrait déjà les images).
   */
  async estimate(referenceId: string): Promise<VisionEstimateDto> {
    const r = this.style.referenceFor(referenceId);
    if (r.status === 'analyzing') {
      throw new AppError('CONFLICT', 'Analyse locale en cours : attendez la fin.');
    }
    const model = this.ctx.config.claude.model;
    pricingFor(model); // modèle sans tarif connu : refus (plafond non garantissable)
    const info = await probeMedia(this.ctx.config.tools.ffprobe, r.sourcePath).catch(() => {
      throw new AppError('MEDIA_NOT_FOUND', 'Fichier de référence introuvable ou illisible');
    });
    const W = info.video?.width ?? 0;
    const H = info.video?.height ?? 0;
    const durationMs = Math.round((info.durationSec ?? 0) * 1000);
    if (!(W > 1 && H > 1) || durationMs < 1000) {
      throw new AppError('MEDIA_UNSUPPORTED', 'Vidéo trop courte ou dimensions inconnues');
    }
    const id = randomUUID();
    const dir = this.dirFor(id);
    const maxWidth = W >= H ? VISION_FRAME_MAX_SIDE : Math.round((VISION_FRAME_MAX_SIDE * W) / H);
    const frames: EstimateFrame[] = [];
    try {
      const times = visionSampleTimes(durationMs, this.config.frames);
      for (const [i, atMs] of times.entries()) {
        const label = `F${i + 1}`;
        const out = await extractFrame({
          ffmpegPath: this.ctx.config.tools.ffmpeg,
          inputPath: r.sourcePath,
          outputPath: path.join(dir, `${label}.jpg`),
          allowedDir: dir,
          atMs,
          videoWidth: W,
          videoHeight: H,
          crop: { x: 0, y: 0, w: 1, h: 1 },
          masks: [],
          maxWidth,
        });
        const bytes = await readFile(out.outputPath);
        frames.push({
          label,
          atMs,
          file: out.outputPath,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          sizeBytes: out.sizeBytes,
          width: out.width,
          height: out.height,
        });
      }
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    }
    const labels = frames.map((f) => f.label);
    const inputTokens =
      estimateTextTokens(VISION_SYSTEM_PROMPT) +
      estimateTextTokens(visionUserText(labels)) +
      estimateTextTokens(JSON.stringify(VISION_JSON_SCHEMA)) +
      frames.reduce((n, f) => n + imageTokens(f.width, f.height) + 8, 0);
    const p = pricingFor(model);
    const estimateUsd = round4(
      (inputTokens * p.cacheWrite + TYPICAL_OUTPUT_TOKENS * p.output) / 1_000_000,
    );
    const maxUsd = round4(visionCeilingUsd(model, inputTokens, VISION_MAX_OUTPUT_TOKENS));
    if (maxUsd > this.config.maxUsd) {
      await rm(dir, { recursive: true, force: true });
      throw new AppError(
        'BUDGET_OVERRUN',
        `Coût maximal de l’analyse (${maxUsd.toFixed(2)} $) au-delà du plafond configuré ` +
          `(STYLE_VISION_MAX_USD = ${this.config.maxUsd} $) : réduisez STYLE_VISION_FRAMES ou ` +
          `relevez le plafond.`,
      );
    }
    const est: Estimate = {
      id,
      referenceId: r.id,
      fingerprint: r.fingerprint,
      dir,
      model,
      frames,
      inputTokens,
      maxOutputTokens: VISION_MAX_OUTPUT_TOKENS,
      estimateUsd,
      maxUsd,
      expiresAt: Date.now() + VISION_ESTIMATE_TTL_MS,
    };
    this.estimates.set(id, est);
    this.prune();
    return this.estimateDto(est);
  }

  private estimateDto(e: Estimate): VisionEstimateDto {
    return {
      estimateId: e.id,
      referenceId: e.referenceId,
      model: e.model,
      pricingVersion: PRICING_VERSION,
      frames: e.frames.map((f) => ({
        label: f.label,
        atMs: f.atMs,
        width: f.width,
        height: f.height,
        sizeBytes: f.sizeBytes,
      })),
      inputTokens: e.inputTokens,
      maxOutputTokens: e.maxOutputTokens,
      estimateUsd: e.estimateUsd,
      maxUsd: e.maxUsd,
      limitUsd: this.config.maxUsd,
      expiresAt: new Date(e.expiresAt).toISOString(),
      claudeConfigured: this.modelProvider() !== null,
    };
  }

  /** Estimations expirées : oubliées, leurs images effacées. */
  private prune() {
    const now = Date.now();
    for (const [id, e] of this.estimates) {
      if (e.expiresAt < now && !this.reserved.has(id)) {
        this.estimates.delete(id);
        void rm(e.dir, { recursive: true, force: true });
      }
    }
  }

  /** Image d'une estimation (affichée au créateur avant son accord). */
  frameFile(estimateId: string, label: string): string {
    const e = this.estimates.get(estimateId);
    const f = e?.frames.find((x) => x.label === label);
    if (!e || !f || e.expiresAt < Date.now()) {
      throw new AppError('NOT_FOUND', 'Estimation expirée ou image inconnue');
    }
    return f.file;
  }

  /**
   * Lance l'appel APRÈS accord explicite : estimation valide pour cette référence, plafond
   * accepté ≥ coût maximal et ≤ plafond absolu. Idempotent par `requestId`.
   */
  run(referenceId: string, body: unknown): VisionRunDto {
    const b = RunBody.safeParse(body);
    if (!b.success) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Accord explicite requis : estimation, plafond accepté et consentement à l’envoi des images',
      );
    }
    const replay = this.db
      .prepare('SELECT * FROM style_reference_vision WHERE request_id = ?')
      .get(b.data.requestId) as RunRow | undefined;
    if (replay) return this.runDto(replay);
    const model = this.modelProvider();
    if (!model) {
      throw new AppError(
        'CLAUDE_NOT_CONFIGURED',
        'Claude API non configurée (ANTHROPIC_API_KEY absente) : aucune analyse visuelle possible.',
      );
    }
    const e = this.estimates.get(b.data.estimateId);
    if (!e || e.referenceId !== referenceId || e.expiresAt < Date.now()) {
      throw new AppError(
        'CONFLICT',
        'Estimation expirée ou d’une autre référence : refaites l’estimation.',
      );
    }
    const r = this.style.referenceFor(referenceId);
    if (r.fingerprint !== e.fingerprint) {
      throw new AppError('MEDIA_SOURCE_CHANGED', 'La référence a changé depuis l’estimation.');
    }
    if (b.data.acceptMaxUsd + 1e-9 < e.maxUsd) {
      throw new AppError(
        'BUDGET_NOT_CONFIRMED',
        `Plafond accepté (${b.data.acceptMaxUsd} $) inférieur au coût maximal (${e.maxUsd} $).`,
      );
    }
    if (b.data.acceptMaxUsd > this.config.maxUsd + 1e-9) {
      throw new AppError(
        'BUDGET_OVERRUN',
        `Plafond accepté au-delà du plafond configuré (${this.config.maxUsd} $).`,
      );
    }
    if (this.activeRun(referenceId)) {
      throw new AppError('CONFLICT', 'Une analyse visuelle de cette référence est déjà en cours.');
    }
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO style_reference_vision (id, reference_id, request_id, status, model,
           prompt_version, pricing_version, frames, estimate_usd, accepted_max_usd)
         VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        referenceId,
        b.data.requestId,
        e.model,
        VISION_PROMPT_VERSION,
        PRICING_VERSION,
        e.frames.length,
        e.estimateUsd,
        b.data.acceptMaxUsd,
      );
    this.reserved.add(e.id);
    this.runnerRef().enqueue({
      type: 'vision_style_reference',
      lane: 'analysis',
      targetKey: `style_vision:${referenceId}`,
      recordingId: null,
      params: { runId: id, estimateId: e.id },
    });
    return this.runDto(this.row(id));
  }

  private activeRun(referenceId: string) {
    return this.db
      .prepare(
        `SELECT id FROM style_reference_vision WHERE reference_id = ? AND status IN ('queued','running')`,
      )
      .get(referenceId);
  }

  private row(id: string): RunRow {
    const r = this.db.prepare('SELECT * FROM style_reference_vision WHERE id = ?').get(id) as
      RunRow | undefined;
    if (!r) throw new AppError('NOT_FOUND', 'Analyse visuelle introuvable');
    return r;
  }

  private runDto(r: RunRow): VisionRunDto {
    const result = r.result_json
      ? (JSON.parse(r.result_json) as { observation: StyleObservation })
      : null;
    return {
      id: r.id,
      referenceId: r.reference_id,
      status: r.status,
      model: r.model,
      frames: r.frames,
      estimateUsd: r.estimate_usd,
      acceptedMaxUsd: r.accepted_max_usd,
      costUsd: r.cost_usd,
      values: result?.observation.values ?? null,
      error: r.error_code ? { code: r.error_code, message: r.error_message ?? '' } : null,
      createdAt: r.created_at,
      finishedAt: r.finished_at,
    };
  }

  /** Historique des analyses visuelles d'une référence (plus récente d'abord). */
  runs(referenceId: string): VisionRunDto[] {
    this.style.referenceFor(referenceId);
    return (
      this.db
        .prepare(
          'SELECT * FROM style_reference_vision WHERE reference_id = ? ORDER BY created_at DESC, rowid DESC',
        )
        .all(referenceId) as RunRow[]
    ).map((r) => this.runDto(r));
  }

  /** Dépense totale des analyses visuelles (affichée au créateur). */
  totalSpentUsd(): number {
    const r = this.db
      .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM style_reference_vision')
      .get() as { s: number };
    return round4(r.s);
  }

  /** Observation de la DERNIÈRE analyse visuelle réussie de la référence (ou null). */
  latestObservation(referenceId: string): StyleObservation | null {
    const r = this.db
      .prepare(
        `SELECT result_json FROM style_reference_vision
         WHERE reference_id = ? AND status = 'succeeded'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(referenceId) as { result_json: string } | undefined;
    return r ? (JSON.parse(r.result_json) as { observation: StyleObservation }).observation : null;
  }

  handlers(): { vision_style_reference: JobHandler } {
    return { vision_style_reference: (job, hctx) => this.runJob(job, hctx) };
  }

  private finish(
    id: string,
    patch: {
      status: 'succeeded' | 'failed';
      costUsd?: number | null;
      usage?: ModelUsage | null;
      result?: unknown;
      error?: { code: string; message: string } | null;
    },
  ) {
    this.db
      .prepare(
        `UPDATE style_reference_vision SET status = ?, cost_usd = ?, usage_json = ?, result_json = ?,
           error_code = ?, error_message = ?, finished_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ?`,
      )
      .run(
        patch.status,
        patch.costUsd ?? null,
        patch.usage ? JSON.stringify(patch.usage) : null,
        patch.result === undefined ? null : JSON.stringify(patch.result),
        patch.error?.code ?? null,
        patch.error ? patch.error.message.slice(0, 500) : null,
        id,
      );
  }

  private async runJob(job: JobDto, { signal }: JobHandlerContext) {
    const { runId, estimateId } = JobParams.parse(job.params);
    const row = this.row(runId);
    const e = this.estimates.get(estimateId);
    this.db.prepare(`UPDATE style_reference_vision SET status = 'running' WHERE id = ?`).run(runId);
    try {
      if (!e) {
        throw new AppError('CONFLICT', 'Estimation introuvable : refaites l’estimation.');
      }
      const model = this.modelProvider();
      if (!model) throw new AppError('CLAUDE_NOT_CONFIGURED', 'Claude API non configurée');
      // Images vérifiées : exactement celles que le créateur a vues.
      const data = new Map<string, string>();
      for (const f of e.frames) {
        const bytes = await readFile(f.file).catch(() => null);
        if (!bytes || createHash('sha256').update(bytes).digest('hex') !== f.sha256) {
          throw new AppError('MEDIA_SOURCE_CHANGED', `Image ${f.label} modifiée ou absente`);
        }
        data.set(f.label, bytes.toString('base64'));
      }
      const labels = e.frames.map((f) => f.label);
      const req: ModelRequest = {
        stage: 'style_vision',
        model: e.model,
        effort: 'medium',
        maxTokens: e.maxOutputTokens,
        promptVersion: VISION_PROMPT_VERSION,
        system: VISION_SYSTEM_PROMPT,
        userText: visionUserText(labels),
        images: e.frames.map((f) => ({
          label: f.label,
          derivativeId: `style-vision:${e.id}:${f.label}`,
          sha256: f.sha256,
          sizeBytes: f.sizeBytes,
          mediaType: 'image/jpeg',
        })),
        schemaName: 'style_vision_report',
        schema: VISION_JSON_SCHEMA,
      };
      let outcome;
      try {
        outcome = await model.call(req, {
          signal,
          timeoutMs: CALL_TIMEOUT_MS,
          loadImage: (img) => Promise.resolve(data.get(img.label)!),
        });
      } catch (err) {
        if (err instanceof ModelCallError) {
          throw new AppError('CLAUDE_API_ERROR', `Appel à Claude échoué : ${err.message}`);
        }
        throw err;
      }
      const cost = round4(costUsd(e.model, outcome.usage));
      if (outcome.kind === 'refused') {
        this.finish(runId, {
          status: 'failed',
          costUsd: cost,
          usage: outcome.usage,
          error: {
            code: 'CLAUDE_REFUSED',
            message: `Claude a refusé l’analyse${outcome.category ? ` (${outcome.category})` : ''}.`,
          },
        });
        return { runId };
      }
      if (outcome.kind === 'truncated') {
        this.finish(runId, {
          status: 'failed',
          costUsd: cost,
          usage: outcome.usage,
          error: {
            code: 'CLAUDE_TRUNCATED',
            message: 'Réponse tronquée (plafond de sortie atteint).',
          },
        });
        return { runId };
      }
      let report: VisionReport;
      try {
        if (outcome.unexpectedBlocks.length) {
          throw new VisionReportError(`Blocs inattendus : ${outcome.unexpectedBlocks.join(', ')}`);
        }
        report = parseVisionReport(outcome.text, labels);
      } catch (err) {
        this.finish(runId, {
          status: 'failed',
          costUsd: cost,
          usage: outcome.usage,
          error: {
            code: 'CLAUDE_INVALID_RESPONSE',
            message: err instanceof Error ? err.message : String(err),
          },
        });
        return { runId };
      }
      const observation = visionObservation(row.reference_id, report);
      this.finish(runId, {
        status: 'succeeded',
        costUsd: cost,
        usage: outcome.usage,
        // Seulement des valeurs mesurées par image (booléens, positions, couleurs, nombres).
        result: { observation, frames: report.frames },
        error: null,
      });
      return { runId };
    } catch (err) {
      this.finish(runId, {
        status: 'failed',
        error: {
          code: err instanceof AppError ? err.code : 'INTERNAL',
          message: err instanceof Error ? err.message : String(err),
        },
      });
      throw err;
    } finally {
      // Les images envoyées ne sont jamais conservées après l'appel.
      this.reserved.delete(estimateId);
      if (e) {
        this.estimates.delete(e.id);
        await rm(e.dir, { recursive: true, force: true });
      }
    }
  }
}
