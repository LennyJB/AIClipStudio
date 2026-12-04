/**
 * Reconnaissance d'image locale (CLIP) pour la détection des types de contenu (détecteur v3).
 *
 *  - INSTALLATION : téléchargement unique du modèle, seulement sur demande explicite du créateur
 *    (`acceptDownloadBytes` = taille exacte affichée), depuis une révision figée ; taille et
 *    SHA-256 de chaque fichier vérifiés avant de l'accepter ; fichiers écrits en `.part` puis
 *    renommés : jamais de modèle à moitié installé. Aucun autre accès réseau dans l'application ;
 *  - ANALYSE : le worker Python (`vision.py`) décode des images de l'original en lecture seule
 *    (commande FFmpeg construite par `visionFrameArgs`) et renvoie, pour chaque image, une
 *    probabilité par type de contenu. Aucune image n'est écrite ni envoyée.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { z } from 'zod';
import { runProcess, visionFrameArgs } from '@acs/media';
import { AppError } from '@acs/shared';
import { VISION_SCRIPT } from '@acs/transcription';
import type { ImageSample } from '@acs/editorial';
import type { AppContext } from '../context';
import type { JobHandler, JobHandlerContext, JobRunner } from '../jobs/runner';
import { JobRepository, type JobDto } from '../recordings/repository';
import {
  CLIP_MODEL,
  fileUrl,
  totalBytes,
  VISION_PROMPTS,
  visionIdentity,
  type VisionModelManifest,
} from './model';

const MARKER = 'installed.json';
const TARGET = 'install_vision_model';

export const InstallRequestSchema = z
  .object({
    /** Taille annoncée au créateur et acceptée par lui (octets) : doit être exacte. */
    acceptDownloadBytes: z.number().int().positive(),
  })
  .strict();

const Marker = z.object({
  id: z.string(),
  revision: z.string(),
  files: z.array(z.object({ name: z.string(), size: z.number(), sha256: z.string() })),
  installedAt: z.string(),
});

const WorkerLine = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('frame'),
    tMs: z.number().int().min(0),
    probs: z.record(z.string(), z.number().min(0).max(1)),
  }),
  z.object({ type: z.literal('progress'), tMs: z.number().int().min(0) }),
  z.object({ type: z.literal('done'), frames: z.number().int().min(0), provider: z.string() }),
  z.object({ type: z.literal('error'), message: z.string() }),
]);

export interface VisionModelStatus {
  state: 'absent' | 'installed';
  model: {
    id: string;
    name: string;
    license: string;
    source: string;
    revision: string;
    totalBytes: number;
  };
  installedAt: string | null;
  /** Installation en cours ou en attente. */
  job: JobDto | null;
  /** Dernière installation échouée (message), null sinon. */
  lastError: string | null;
}

export class VisionModelService {
  private readonly jobs: JobRepository;

  constructor(
    private readonly ctx: AppContext,
    private readonly runnerRef: () => JobRunner,
    readonly manifest: VisionModelManifest = CLIP_MODEL,
  ) {
    this.jobs = new JobRepository(ctx.db);
  }

  private get dir() {
    return this.ctx.config.vision.modelDir;
  }

  /** Identité de la reconnaissance utilisée (null : modèle absent). Entre dans la clé de détection. */
  async identity(): Promise<string | null> {
    return (await this.installed())
      ? visionIdentity(this.manifest, this.ctx.config.vision.intervalSec)
      : null;
  }

  /**
   * Modèle installé : marqueur écrit APRÈS vérification des empreintes, correspondant à ce
   * manifeste, et chaque fichier présent avec sa taille exacte.
   */
  async installed(): Promise<{ installedAt: string } | null> {
    try {
      const m = Marker.parse(JSON.parse(await readFile(path.join(this.dir, MARKER), 'utf8')));
      if (m.id !== this.manifest.id || m.revision !== this.manifest.revision) return null;
      for (const f of this.manifest.files) {
        const rec = m.files.find((x) => x.name === f.name);
        if (!rec || rec.sha256 !== f.sha256) return null;
        if ((await stat(path.join(this.dir, f.name))).size !== f.size) return null;
      }
      return { installedAt: m.installedAt };
    } catch {
      return null;
    }
  }

  async status(): Promise<VisionModelStatus> {
    const inst = await this.installed();
    const active = this.jobs.findActiveByTarget(TARGET);
    const last = this.jobs
      .listRecent({ limit: 200 })
      .find((j) => j.type === 'install_vision_model' && j.status !== 'queued');
    return {
      state: inst ? 'installed' : 'absent',
      model: {
        id: this.manifest.id,
        name: this.manifest.name,
        license: this.manifest.license,
        source: `${this.ctx.config.vision.downloadBaseUrl}/${this.manifest.repo}`,
        revision: this.manifest.revision,
        totalBytes: totalBytes(this.manifest),
      },
      installedAt: inst?.installedAt ?? null,
      job: active,
      lastError:
        !inst && !active && last && last.status !== 'succeeded'
          ? (last.error?.message ?? 'Installation interrompue')
          : null,
    };
  }

  /** Lance le téléchargement, seulement si le créateur a accepté la taille exacte. */
  async requestInstall(body: unknown): Promise<VisionModelStatus> {
    const { acceptDownloadBytes } = InstallRequestSchema.parse(body);
    const total = totalBytes(this.manifest);
    if (acceptDownloadBytes !== total) {
      throw new AppError(
        'VALIDATION_FAILED',
        `Confirmez le téléchargement de ${Math.round(total / 1e6)} Mo (taille exacte : ${total} octets)`,
      );
    }
    if (!(await this.installed())) {
      this.runnerRef().enqueue({
        type: 'install_vision_model',
        lane: 'interactive',
        targetKey: TARGET,
        recordingId: null,
        params: { modelId: this.manifest.id, revision: this.manifest.revision },
      });
    }
    return this.status();
  }

  /** Supprime le modèle de cet ordinateur (fichiers du modèle uniquement). */
  async remove(): Promise<VisionModelStatus> {
    if (this.jobs.findActiveByTarget(TARGET)) {
      throw new AppError(
        'CONFLICT',
        'Installation en cours : annulez-la avant de supprimer le modèle',
      );
    }
    // Marqueur d'abord : un modèle partiellement supprimé n'est jamais vu comme installé.
    await rm(path.join(this.dir, MARKER), { force: true });
    for (const f of this.manifest.files) {
      await rm(path.join(this.dir, f.name), { force: true });
      await rm(path.join(this.dir, `${f.name}.part`), { force: true });
    }
    this.ctx.log.info({ model: this.manifest.id }, 'Modèle de reconnaissance d’image supprimé');
    return this.status();
  }

  handlers(): { install_vision_model: JobHandler } {
    return { install_vision_model: (_job, hctx) => this.install(hctx) };
  }

  private async fileOk(file: string, size: number, sha256: string): Promise<boolean> {
    try {
      if ((await stat(file)).size !== size) return false;
      const h = createHash('sha256');
      await pipeline(createReadStream(file), h);
      return h.digest('hex') === sha256;
    } catch {
      return false;
    }
  }

  private async install({ signal, reportProgress }: JobHandlerContext) {
    await mkdir(this.dir, { recursive: true });
    const total = totalBytes(this.manifest);
    let done = 0;
    for (const f of this.manifest.files) {
      const final = path.join(this.dir, f.name);
      if (await this.fileOk(final, f.size, f.sha256)) {
        done += f.size;
        reportProgress(done / total);
        continue;
      }
      const part = `${final}.part`;
      const url = fileUrl(this.ctx.config.vision.downloadBaseUrl, this.manifest, f);
      try {
        const res = await fetch(url, { signal, redirect: 'follow' });
        if (!res.ok || !res.body) {
          throw new AppError('INTERNAL', `Téléchargement refusé (${res.status}) : ${f.name}`);
        }
        const hash = createHash('sha256');
        let bytes = 0;
        const meter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            bytes += chunk.length;
            if (bytes > f.size) {
              cb(new AppError('INTERNAL', `Fichier plus gros qu’attendu : ${f.name}`));
              return;
            }
            hash.update(chunk);
            reportProgress((done + bytes) / total);
            cb(null, chunk);
          },
        });
        await pipeline(
          Readable.fromWeb(res.body as WebReadableStream),
          meter,
          createWriteStream(part),
          { signal },
        );
        const digest = hash.digest('hex');
        if (bytes !== f.size || digest !== f.sha256) {
          throw new AppError(
            'INTERNAL',
            `Fichier ${f.name} refusé : empreinte ou taille différente de la révision attendue`,
          );
        }
        await rename(part, final);
        done += f.size;
      } catch (err) {
        await rm(part, { force: true });
        if (signal.aborted) throw new AppError('CANCELLED', 'Téléchargement annulé');
        if (err instanceof AppError) throw err;
        throw new AppError(
          'INTERNAL',
          `Téléchargement impossible (${f.name}) : ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const marker = {
      id: this.manifest.id,
      revision: this.manifest.revision,
      files: this.manifest.files.map(({ name, size, sha256 }) => ({ name, size, sha256 })),
      installedAt: new Date().toISOString(),
    };
    await writeFile(path.join(this.dir, MARKER), JSON.stringify(marker, null, 2));
    this.ctx.log.info(
      { model: this.manifest.id, bytes: total },
      'Modèle de reconnaissance d’image installé',
    );
    return { modelId: this.manifest.id, bytes: total };
  }

  private workerCommand(): string[] {
    return (
      this.ctx.config.vision.workerCommand ?? [this.ctx.config.tools.python, '-u', VISION_SCRIPT]
    );
  }

  /**
   * Analyse les images de l'original (lecture seule). `onProgress` reçoit la part parcourue
   * (0..1) d'après l'instant de la dernière image.
   */
  async classify(
    sourcePath: string,
    durationMs: number,
    opts: { signal: AbortSignal; onProgress?: (p: number) => void },
  ): Promise<{ samples: ImageSample[]; provider: string }> {
    if (!(await this.installed())) {
      throw new AppError('VALIDATION_FAILED', 'Modèle de reconnaissance d’image non installé');
    }
    const request = {
      modelDir: this.dir,
      ffmpeg: this.ctx.config.tools.ffmpeg,
      ffmpegArgs: visionFrameArgs(sourcePath, this.ctx.config.vision.intervalSec),
      prompts: VISION_PROMPTS,
    };
    const samples: ImageSample[] = [];
    let done: { provider: string } | null = null;
    let failure: string | null = null;
    const [cmd, ...args] = this.workerCommand();
    const res = await runProcess(cmd!, [...args, JSON.stringify(request)], {
      signal: opts.signal,
      captureStdout: false,
      onStdoutLine: (raw) => {
        const line = raw.trim();
        if (!line.startsWith('{')) return;
        let parsed;
        try {
          parsed = WorkerLine.safeParse(JSON.parse(line));
        } catch {
          return;
        }
        if (!parsed.success) return;
        const ev = parsed.data;
        if (ev.type === 'frame') samples.push({ tMs: ev.tMs, probs: ev.probs });
        else if (ev.type === 'progress')
          opts.onProgress?.(Math.min(1, ev.tMs / Math.max(1, durationMs)));
        else if (ev.type === 'done') done = { provider: ev.provider };
        else failure = ev.message;
      },
    });
    if (res.aborted) throw new AppError('CANCELLED', 'Détection annulée');
    const finished = done as { provider: string } | null;
    if (res.exitCode !== 0 || !finished) {
      throw new AppError(
        'INTERNAL',
        `Reconnaissance d’image impossible : ${failure ?? res.stderrTail.slice(-300) ?? 'erreur inconnue'}`,
      );
    }
    return { samples, provider: finished.provider };
  }
}
