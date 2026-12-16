/**
 * Bibliothèque de médias (étape 7, PR 7f) : images fixes et effets sonores importés par le
 * créateur, ré-encodés et stockés sous `storage/assets/`.
 *
 *  - Import : flux reçu dans un dossier temporaire (taille bornée PENDANT la réception, empreinte
 *    calculée au vol), validation et normalisation (`@acs/media` `importAsset`), déplacement
 *    atomique vers `assets/<2 car.>/<id>.png|wav`, ligne en base. Identifiant = sha256 des
 *    octets importés : un même fichier n'est jamais stocké deux fois (déduplication).
 *  - Aucun chemin ne vient du client : le fichier est résolu en base (chemin relatif contrôlé
 *    par la base ET par `toAbs`) puis ouvert par `openServableFile` (pas de lien symbolique,
 *    strictement dans le dossier de la bibliothèque).
 *  - Suppression : refusée tant que le média est référencé par un projet (document d'une
 *    version, journal d'édition — une annulation pourrait le ramener) ou un rendu non terminé.
 *    Vérification et suppression dans la même transaction `BEGIN IMMEDIATE` que les lots
 *    d'édition : un lot qui ajoute le média ne peut pas s'intercaler.
 *  - Fichier manquant ou altéré (même de même taille), fichier normalisé comme aperçu : signalé
 *    (`status: 'missing'`, empreintes vérifiées), jamais servi (refus `ASSET_MISSING`), jamais
 *    remplacé en silence ; un rendu qui en dépend est refusé. Réimporter le même fichier le répare.
 *  - Rendu : chaque média utilisé est revérifié (empreinte) et COPIÉ dans le dossier de travail
 *    du rendu : sa suppression ou son altération pendant le rendu est sans effet.
 *  - VIDÉOS (PR C2) : même réception en flux (plafond propre), signature et extension vérifiées
 *    à la réception, puis ré-encodage en TÂCHE DE FOND (`import_video_asset`, avec progression)
 *    en MP4 standard + vignette + forme d'onde ; la ligne n'existe qu'une fois tout vérifié. Les
 *    empreintes des vidéos sont calculées et revérifiées EN FLUX ; le fichier est servi par
 *    morceaux (en-tête Range) après vérification.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  ASSET_NORMALIZER_VERSION,
  checkExtension,
  checkVideoExtension,
  importAsset,
  importVideoAsset,
  isVideoFileName,
  reject,
  sha256File,
  sha256Stream,
  sniffAssetFormat,
  sniffVideoFormat,
  VIDEO_NORMALIZER_VERSION,
} from '@acs/media';
import { AppError } from '@acs/shared';
import type { ClipProjectV2 } from '@acs/timeline';
import type { AppContext } from '../context';
import type { JobHandler, JobHandlerContext, JobRunner } from '../jobs/runner';
import type { JobDto } from '../recordings/repository';
import { openServableFile, type OpenedFile } from '../review/servable-file';
import { parse } from '../routes/validation';
import { toAbs } from '../storage/paths';

export const ASSET_RIGHTS = ['own', 'licensed', 'public_domain'] as const;
export type AssetRights = (typeof ASSET_RIGHTS)[number];

/** Paramètres d'un import : nom AFFICHÉ (jamais un chemin), déclaration de droits obligatoire. */
export const ImportQuerySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      // Uniquement le nom affiché : aucun séparateur de dossier, aucun caractère de contrôle.
      .refine(
        (n) => !/[\\/]/u.test(n) && ![...n].some((c) => c.charCodeAt(0) < 32),
        'nom de fichier invalide',
      ),
    rights: z.enum(ASSET_RIGHTS),
    rightsNote: z.string().trim().max(300).optional(),
  })
  .strict();

const AssetIdSchema = z.string().regex(/^[0-9a-f]{64}$/u, 'identifiant de média invalide');

export type AssetKind = 'image' | 'audio' | 'video';

interface AssetRow {
  id: string;
  kind: AssetKind;
  source_format: string;
  format: 'png' | 'wav' | 'mp4';
  rel_path: string;
  preview_rel_path: string | null;
  preview_sha256: string | null;
  file_sha256: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  peaks_json: string | null;
  display_name: string;
  rights: AssetRights;
  rights_note: string | null;
  created_at: string;
  /** Vidéos : 1 si elle a du son, 0 sinon ; null pour les autres médias. */
  has_audio: number | null;
}

/** Vue publique d'un média : AUCUN chemin. */
export interface AssetDto {
  id: string;
  kind: AssetKind;
  sourceFormat: string;
  displayName: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  peaks: number[] | null;
  rights: AssetRights;
  rightsNote: string | null;
  createdAt: string;
  /** `missing` : fichier absent ou altéré sur le disque (réimporter le même fichier le répare). */
  status: 'ok' | 'missing';
  /** Vidéo : a-t-elle du son ? (null : image ou son). */
  hasAudio: boolean | null;
}

/** Résultat d'un import : média prêt, ou vidéo en cours de préparation (tâche de fond). */
export type ImportResult =
  { asset: AssetDto; duplicate: boolean } | { pending: { job: JobDto; displayName: string } };

const VideoJobParams = z
  .object({
    id: z.string().regex(/^[0-9a-f]{64}$/u),
    work: z.string().regex(/^[0-9a-f-]{36}$/u),
    name: z.string().min(1).max(200),
    rights: z.enum(ASSET_RIGHTS),
    rightsNote: z.string().max(300).nullable(),
  })
  .strict();

export interface AssetUsage {
  /** Projets qui référencent le média (version, point de contrôle ou journal). */
  projectIds: string[];
  /** Rendus en attente ou en cours de ces projets. */
  activeRenders: number;
}

/** Médias référencés par un document (calques image et mème, effets sonores, vidéos v3). */
export function referencedAssets(d: ClipProjectV2): {
  image: string[];
  audio: string[];
  video: string[];
} {
  const image = new Set<string>();
  for (const o of d.overlays) if (o.kind !== 'text' && o.assetId) image.add(o.assetId);
  const audio = new Set(d.audio.sfx.map((s) => s.assetId));
  const video = new Set((d.videos ?? []).map((v) => v.assetId));
  return { image: [...image].sort(), audio: [...audio].sort(), video: [...video].sort() };
}

/**
 * Médias RÉELLEMENT utilisés par un rendu (même règle que le plan, `@acs/render`) : images et
 * mèmes toujours ; effets sonores seulement si l'export a du son. Un export sans son ne charge ni
 * n'exige aucun fichier d'effet sonore. La protection contre la suppression, elle, porte sur
 * TOUS les médias référencés (`referencedAssets`, `usage`).
 */
export function renderAssets(
  d: ClipProjectV2,
  o: { audio?: boolean } = {},
): { image: string[]; audio: string[]; video: string[] } {
  const r = referencedAssets(d);
  // Vidéos en calques : toujours (leur image est rendue, même sans son).
  return {
    image: r.image,
    audio: d.audio.silent || o.audio === false ? [] : r.audio,
    video: r.video,
  };
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export class AssetService {
  private readonly dir: string;
  private readonly incoming: string;

  constructor(
    private readonly ctx: AppContext,
    private readonly runnerRef: (() => JobRunner) | null = null,
  ) {
    this.dir = ctx.config.paths.assets;
    this.incoming = path.join(this.dir, '.incoming');
  }

  /* ------------------------------ Lecture ------------------------------ */

  private row(id: string): AssetRow | undefined {
    return this.ctx.db.prepare('SELECT * FROM media_assets WHERE id = ?').get(id) as
      AssetRow | undefined;
  }

  private rowOrThrow(id: string): AssetRow {
    const r = this.row(parse(AssetIdSchema, id));
    if (!r) throw new AppError('NOT_FOUND', 'Média introuvable dans la bibliothèque');
    return r;
  }

  /**
   * Empreintes déjà vérifiées, par fichier et par état du fichier sur le disque (taille, dates de
   * modification et de changement d'inode, numéro d'inode) : la liste ne relit pas chaque fichier
   * à chaque affichage, mais tout remplacement (même de même taille) change `ctime` et impose une
   * nouvelle vérification. Les fichiers SERVIS sont, eux, toujours revérifiés octet par octet.
   */
  private readonly verified = new Map<string, string>();

  /** Fichier présent, ordinaire, dans la bibliothèque, et identique à son empreinte. */
  private async fileMatches(rel: string, expectedSha: string): Promise<boolean> {
    const abs = toAbs(this.ctx.config.paths.storage, rel);
    try {
      const st = await stat(abs);
      if (!st.isFile()) return false;
      const key = `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}:${expectedSha}`;
      if (this.verified.get(abs) === key) return true;
      const ok = rel.endsWith('.mp4')
        ? await this.streamVerified(rel, expectedSha)
        : (await this.readVerified(rel, expectedSha)) !== null;
      if (ok) this.verified.set(abs, key);
      else this.verified.delete(abs);
      return ok;
    } catch {
      this.verified.delete(abs);
      return false;
    }
  }

  /**
   * Lit un fichier de la bibliothèque (pas de lien symbolique, strictement dans le dossier) et le
   * renvoie seulement s'il correspond à son empreinte ; null sinon. Les octets renvoyés sont ceux
   * qui ont été vérifiés (aucun écart entre vérification et utilisation).
   */
  private async readVerified(rel: string, expectedSha: string): Promise<Buffer | null> {
    let file: OpenedFile;
    try {
      file = await openServableFile(
        toAbs(this.ctx.config.paths.storage, rel),
        this.dir,
        path.extname(rel).toLowerCase(),
      );
    } catch {
      return null;
    }
    try {
      const b = await file.handle.readFile();
      return sha256(b) === expectedSha ? b : null;
    } catch {
      return null;
    } finally {
      await file.handle.close();
    }
  }

  /** Vidéo : empreinte recalculée EN FLUX (jamais le fichier entier en mémoire). */
  private async streamVerified(rel: string, expectedSha: string): Promise<boolean> {
    let file: OpenedFile;
    try {
      file = await openServableFile(toAbs(this.ctx.config.paths.storage, rel), this.dir, '.mp4');
    } catch {
      return false;
    }
    try {
      const h = createHash('sha256');
      await pipeline(file.handle.createReadStream({ autoClose: false }), h);
      return h.digest('hex') === expectedSha;
    } catch {
      return false;
    } finally {
      await file.handle.close();
    }
  }

  /** Média intact : fichier normalisé ET aperçu (image) conformes à leurs empreintes. */
  private async present(r: AssetRow): Promise<boolean> {
    if (!(await this.fileMatches(r.rel_path, r.file_sha256))) return false;
    if (r.preview_rel_path) {
      if (!r.preview_sha256) return false;
      if (!(await this.fileMatches(r.preview_rel_path, r.preview_sha256))) return false;
    }
    return true;
  }

  private async dto(r: AssetRow): Promise<AssetDto> {
    return {
      id: r.id,
      kind: r.kind,
      sourceFormat: r.source_format,
      displayName: r.display_name,
      sizeBytes: r.size_bytes,
      width: r.width,
      height: r.height,
      durationMs: r.duration_ms,
      peaks: r.peaks_json ? (JSON.parse(r.peaks_json) as number[]) : null,
      rights: r.rights,
      rightsNote: r.rights_note,
      createdAt: r.created_at,
      status: (await this.present(r)) ? 'ok' : 'missing',
      hasAudio: r.has_audio === null ? null : r.has_audio === 1,
    };
  }

  async list(kind?: AssetKind): Promise<AssetDto[]> {
    const rows = (
      kind
        ? this.ctx.db
            .prepare('SELECT * FROM media_assets WHERE kind = ? ORDER BY created_at DESC, id')
            .all(kind)
        : this.ctx.db.prepare('SELECT * FROM media_assets ORDER BY created_at DESC, id').all()
    ) as AssetRow[];
    return Promise.all(rows.map((r) => this.dto(r)));
  }

  async get(id: string): Promise<AssetDto & { usage: AssetUsage }> {
    const r = this.rowOrThrow(id);
    return { ...(await this.dto(r)), usage: this.usage(r.id) };
  }

  /** Références au média : documents des versions, journal d'édition, rendus en cours. */
  usage(id: string): AssetUsage {
    const db = this.ctx.db;
    const projects = new Set<string>();
    for (const r of db
      .prepare(
        `SELECT DISTINCT project_id FROM clip_project_revisions WHERE instr(document_json, ?) > 0`,
      )
      .all(id) as { project_id: string }[]) {
      projects.add(r.project_id);
    }
    for (const r of db
      .prepare(
        `SELECT DISTINCT project_id FROM clip_project_edits
          WHERE instr(ops_json, ?) > 0 OR instr(inverse_json, ?) > 0`,
      )
      .all(id, id) as { project_id: string }[]) {
      projects.add(r.project_id);
    }
    const ids = [...projects].sort();
    const activeRenders = ids.length
      ? (
          db
            .prepare(
              `SELECT count(*) AS n FROM clip_renders
                WHERE status IN ('queued','running','finalizing')
                  AND project_id IN (${ids.map(() => '?').join(',')})`,
            )
            .get(...ids) as { n: number }
        ).n
      : 0;
    return { projectIds: ids, activeRenders };
  }

  /**
   * Fichier servi (normalisé ou aperçu) : résolu en base, jamais depuis la requête, et REVÉRIFIÉ
   * (empreinte) avant d'être servi ; les octets envoyés sont ceux qui ont été vérifiés. Absent ou
   * altéré : refus explicite (`ASSET_MISSING`), jamais un contenu non vérifié.
   */
  async open(
    id: string,
    variant: 'file' | 'preview',
  ): Promise<{ body: Buffer; contentType: string }> {
    const r = this.rowOrThrow(id);
    if (variant === 'preview' && (r.kind === 'audio' || !r.preview_rel_path || !r.preview_sha256)) {
      throw new AppError('NOT_FOUND', 'Aucun aperçu image pour ce média');
    }
    if (variant === 'file' && r.kind === 'video') {
      throw new AppError('VALIDATION_FAILED', 'Vidéo : lecture par morceaux (openVideo)');
    }
    const body =
      variant === 'preview'
        ? await this.readVerified(r.preview_rel_path!, r.preview_sha256!)
        : await this.readVerified(r.rel_path, r.file_sha256);
    if (!body) {
      this.ctx.log.warn(
        { assetId: r.id, variant },
        'Fichier de la bibliothèque manquant ou altéré',
      );
      throw new AppError(
        'ASSET_MISSING',
        variant === 'preview'
          ? 'Aperçu du média manquant ou altéré : réimportez le fichier'
          : 'Fichier du média manquant ou altéré : réimportez-le',
        { details: { assetIds: [r.id] } },
      );
    }
    return {
      body,
      contentType: variant === 'preview' || r.kind === 'image' ? 'image/png' : 'audio/wav',
    };
  }

  /**
   * Vidéo normalisée à servir par morceaux : VÉRIFIÉE (empreinte, en flux ; mémorisée tant que le
   * fichier ne change pas sur le disque) puis ouverte par `openServableFile`. L'appelant lit la
   * plage demandée sur ce descripteur et le ferme.
   */
  async openVideo(id: string): Promise<OpenedFile> {
    const r = this.rowOrThrow(id);
    if (r.kind !== 'video') throw new AppError('NOT_FOUND', 'Ce média n’est pas une vidéo');
    if (!(await this.fileMatches(r.rel_path, r.file_sha256))) {
      this.ctx.log.warn({ assetId: r.id }, 'Vidéo de la bibliothèque manquante ou altérée');
      throw new AppError(
        'ASSET_MISSING',
        'Fichier de la vidéo manquant ou altéré : réimportez-la',
        {
          details: { assetIds: [r.id] },
        },
      );
    }
    return openServableFile(toAbs(this.ctx.config.paths.storage, r.rel_path), this.dir, '.mp4');
  }

  /* ------------------------------- Import ------------------------------- */

  /**
   * Importe un fichier reçu en flux. Refus explicite (`ASSET_REJECTED`) de tout fichier invalide ;
   * un fichier déjà présent (même empreinte) est renvoyé tel quel (`duplicate: true`).
   */
  async import(
    stream: Readable,
    query: unknown,
    signal?: AbortSignal,
    declaredBytes?: number,
  ): Promise<ImportResult> {
    const q = parse(ImportQuerySchema, query);
    const limits = this.ctx.config.assets;
    // Vidéo (choisie par l'extension déclarée, revérifiée par la signature) : plafond propre.
    const video = isVideoFileName(q.name);
    const maxBytes = video ? limits.video.maxBytes : limits.maxBytes;
    if (declaredBytes !== undefined && declaredBytes > maxBytes) {
      // Taille annoncée excessive : refus avant toute écriture.
      stream.resume();
      throw reject(
        'too_large',
        `Fichier trop volumineux (${Math.floor(maxBytes / 1024 / 1024)} Mo au plus)`,
      );
    }
    const workId = randomUUID();
    const work = path.join(this.incoming, workId);
    await mkdir(work, { recursive: true });
    // Vidéo confiée à une tâche de fond : son dossier de travail lui appartient.
    let handedOver = false;
    try {
      const upload = path.join(work, 'upload.bin');
      const hash = createHash('sha256');
      let size = 0;
      let tooLarge = false;
      const meter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          size += chunk.length;
          // Taille bornée PENDANT la réception : au-delà, plus rien n'est écrit ; le reste du
          // corps est lu et jeté (la réponse de refus peut ainsi être envoyée proprement).
          if (size > maxBytes) tooLarge = true;
          if (tooLarge) {
            cb();
            return;
          }
          hash.update(chunk);
          cb(null, chunk);
        },
      });
      try {
        await pipeline(stream, meter, createWriteStream(upload, { flags: 'wx' }));
      } catch {
        throw new AppError('VALIDATION_FAILED', 'Réception du fichier interrompue');
      }
      if (tooLarge) {
        throw reject(
          'too_large',
          `Fichier trop volumineux (${Math.floor(maxBytes / 1024 / 1024)} Mo au plus)`,
        );
      }
      if (size === 0) throw reject('empty', 'Fichier vide');
      const id = hash.digest('hex');
      // Signature et extension déclarée vérifiées AVANT toute déduplication : un fichier déjà
      // importé n'est jamais accepté sous un nom dont l'extension contredit son contenu.
      const head = Buffer.alloc(64);
      const fh = await open(upload, 'r');
      try {
        await fh.read(head, 0, 64, 0);
      } finally {
        await fh.close();
      }
      if (video) {
        const vf = sniffVideoFormat(head);
        if (!vf) throw reject('format', 'Format vidéo non reconnu (MP4, MOV, M4V, WebM, MKV)');
        checkVideoExtension(q.name, vf);
        const existingVideo = this.row(id);
        if (existingVideo && (await this.present(existingVideo))) {
          return { asset: await this.dto(existingVideo), duplicate: true };
        }
        if (!this.runnerRef) throw new AppError('INTERNAL', 'File des traitements indisponible');
        const { job } = this.runnerRef().enqueue({
          type: 'import_video_asset',
          lane: 'heavy',
          targetKey: `import_video_asset:${id}`,
          recordingId: null,
          params: {
            id,
            work: workId,
            name: q.name.slice(0, 120),
            rights: q.rights,
            rightsNote: q.rightsNote || null,
          },
        });
        handedOver = true;
        return { pending: { job, displayName: q.name.slice(0, 120) } };
      }
      const format = sniffAssetFormat(head);
      if (!format) {
        throw reject(
          'format',
          'Format non reconnu ou refusé (SVG, HTML, scripts et listes de lecture sont toujours refusés)',
        );
      }
      checkExtension(q.name, format);
      const existing = this.row(id);
      if (existing && (await this.present(existing))) {
        return { asset: await this.dto(existing), duplicate: true };
      }
      const n = await importAsset({
        ffmpeg: this.ctx.config.tools.ffmpeg,
        ffprobe: this.ctx.config.tools.ffprobe,
        input: upload,
        declaredName: q.name,
        workDir: path.join(work, 'out'),
        limits,
        ...(signal ? { signal } : {}),
      });
      const shard = id.slice(0, 2);
      const relPath = `assets/${shard}/${id}.${n.format}`;
      const relPreview = n.preview ? `assets/${shard}/${id}.preview.png` : null;
      const previewSha = n.preview ? await sha256File(n.preview) : null;
      await mkdir(path.join(this.dir, shard), { recursive: true });
      if (n.preview && relPreview) {
        await rename(n.preview, toAbs(this.ctx.config.paths.storage, relPreview));
      }
      await rename(n.file, toAbs(this.ctx.config.paths.storage, relPath));
      if (existing) {
        // Ligne existante, fichier manquant ou altéré : réparé par le même import (mêmes octets).
        if (
          existing.file_sha256 !== n.fileSha256 ||
          existing.size_bytes !== n.sizeBytes ||
          existing.preview_sha256 !== previewSha
        ) {
          throw new AppError(
            'ASSET_MISSING',
            'Le fichier réimporté ne reproduit pas le média enregistré (version de FFmpeg différente ?)',
            { details: { assetIds: [id] } },
          );
        }
        this.ctx.log.info({ assetId: id }, 'Média réparé par réimportation');
        return { asset: await this.dto(existing), duplicate: true };
      }
      this.ctx.db
        .prepare(
          `INSERT INTO media_assets (id, kind, source_format, format, rel_path, preview_rel_path,
             preview_sha256, file_sha256, size_bytes, width, height, duration_ms, peaks_json,
             display_name, rights, rights_note, normalizer_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        )
        .run(
          id,
          n.kind,
          n.sourceFormat,
          n.format,
          relPath,
          relPreview,
          previewSha,
          n.fileSha256,
          n.sizeBytes,
          n.width,
          n.height,
          n.durationMs,
          n.peaks ? JSON.stringify(n.peaks) : null,
          q.name.slice(0, 120),
          q.rights,
          q.rightsNote || null,
          ASSET_NORMALIZER_VERSION,
        );
      this.ctx.log.info({ assetId: id, kind: n.kind }, 'Média importé dans la bibliothèque');
      return { asset: await this.dto(this.row(id)!), duplicate: false };
    } finally {
      // L'import d'origine n'est JAMAIS conservé : seul le fichier normalisé l'est.
      if (!handedOver) await rm(work, { recursive: true, force: true });
    }
  }

  handlers(): { import_video_asset: JobHandler } {
    return { import_video_asset: (job, hctx) => this.runVideoImport(job, hctx) };
  }

  /** Tâche de fond : ré-encodage, vignette, forme d'onde, puis ligne en base. */
  private async runVideoImport(job: JobDto, { signal, reportProgress }: JobHandlerContext) {
    const p = VideoJobParams.parse(job.params);
    const work = path.join(this.incoming, p.work);
    try {
      const upload = path.join(work, 'upload.bin');
      const existing = this.row(p.id);
      if (existing && (await this.present(existing))) return { assetId: p.id, duplicate: true };
      const n = await importVideoAsset({
        ffmpeg: this.ctx.config.tools.ffmpeg,
        ffprobe: this.ctx.config.tools.ffprobe,
        input: upload,
        declaredName: p.name,
        workDir: path.join(work, 'out'),
        limits: this.ctx.config.assets.video,
        signal,
        onProgress: (x) => reportProgress(Math.min(0.95, x * 0.95)),
      });
      const shard = p.id.slice(0, 2);
      const relPath = `assets/${shard}/${p.id}.mp4`;
      const relPreview = `assets/${shard}/${p.id}.preview.png`;
      const previewSha = await sha256File(n.poster);
      await mkdir(path.join(this.dir, shard), { recursive: true });
      await rename(n.poster, toAbs(this.ctx.config.paths.storage, relPreview));
      await rename(n.file, toAbs(this.ctx.config.paths.storage, relPath));
      if (existing) {
        // Ligne existante, fichier manquant ou altéré : réparé seulement s'il est identique.
        if (existing.file_sha256 !== n.fileSha256 || existing.preview_sha256 !== previewSha) {
          throw new AppError(
            'ASSET_MISSING',
            'La vidéo réimportée ne reproduit pas le média enregistré (version de FFmpeg différente ?)',
            { details: { assetIds: [p.id] } },
          );
        }
        this.ctx.log.info({ assetId: p.id }, 'Vidéo réparée par réimportation');
        return { assetId: p.id, duplicate: true };
      }
      this.ctx.db
        .prepare(
          `INSERT INTO media_assets (id, kind, source_format, format, rel_path, preview_rel_path,
             preview_sha256, file_sha256, size_bytes, width, height, duration_ms, peaks_json,
             display_name, rights, rights_note, normalizer_version, has_audio)
           VALUES (?, 'video', ?, 'mp4', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        )
        .run(
          p.id,
          n.sourceFormat,
          relPath,
          relPreview,
          previewSha,
          n.fileSha256,
          n.sizeBytes,
          n.width,
          n.height,
          n.durationMs,
          n.peaks ? JSON.stringify(n.peaks) : null,
          p.name,
          p.rights,
          p.rightsNote,
          VIDEO_NORMALIZER_VERSION,
          n.hasAudio ? 1 : 0,
        );
      this.ctx.log.info(
        { assetId: p.id, durationMs: n.durationMs, hasAudio: n.hasAudio },
        'Vidéo importée dans la bibliothèque',
      );
      return { assetId: p.id, duplicate: false };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /* ----------------------------- Suppression ---------------------------- */

  /**
   * Supprime un média qui n'est plus référencé. La vérification et la suppression de la ligne se
   * font sous `BEGIN IMMEDIATE` (aucun lot d'édition ne peut s'intercaler) ; les fichiers sont
   * effacés ensuite (un échec laisse au pire un fichier orphelin, retiré au démarrage).
   */
  async remove(id: string): Promise<{ deleted: true }> {
    const r = this.rowOrThrow(id);
    this.ctx.db
      .transaction(() => {
        const u = this.usage(r.id);
        if (u.projectIds.length || u.activeRenders) {
          throw new AppError(
            'ASSET_IN_USE',
            `Média utilisé par ${u.projectIds.length} projet(s)${u.activeRenders ? ` et ${u.activeRenders} rendu(s) en cours` : ''} : retirez-le d’abord des projets`,
            { details: { projects: u.projectIds.length, activeRenders: u.activeRenders } },
          );
        }
        this.ctx.db.prepare('DELETE FROM media_assets WHERE id = ?').run(r.id);
      })
      .immediate();
    for (const rel of [r.rel_path, r.preview_rel_path]) {
      if (rel) await rm(toAbs(this.ctx.config.paths.storage, rel), { force: true });
    }
    this.ctx.log.info({ assetId: r.id }, 'Média supprimé de la bibliothèque');
    return { deleted: true };
  }

  /* ------------------------ Édition et rendu ---------------------------- */

  /**
   * Garde des lots d'édition (appelée DANS leur transaction) : tout média référencé par le
   * document existe et a le bon type (image pour un calque, son pour un effet sonore).
   */
  assertReferencable(d: ClipProjectV2) {
    const refs = referencedAssets(d);
    const bad: string[] = [];
    const check = this.ctx.db.prepare('SELECT kind FROM media_assets WHERE id = ?');
    // Vidéos : type de média ajouté à la bibliothèque avec la PR C2 ; d'ici là, toute référence
    // vidéo est refusée (aucun média de ce type ne peut exister).
    for (const [kind, ids] of [
      ['image', refs.image],
      ['audio', refs.audio],
      ['video', refs.video],
    ] as const) {
      for (const id of ids) {
        const row = check.get(id) as { kind: string } | undefined;
        if (!row || row.kind !== kind) bad.push(id);
      }
    }
    if (bad.length) {
      throw new AppError(
        'ASSET_MISSING',
        'Média absent de la bibliothèque (ou de mauvais type) : importez-le avant de l’utiliser',
        { details: { assetIds: bad } },
      );
    }
  }

  /**
   * Prépare les médias d'un rendu : chacun doit exister, être intact (empreinte) et est COPIÉ
   * dans `workDir` (nom = identifiant). Retourne les noms de fichiers relatifs à `workDir`.
   * Aucun repli : un média UTILISÉ manquant ou altéré fait échouer le rendu explicitement. Seuls
   * les médias utilisés sont copiés (`renderAssets`) ; l'image exacte (`audio: false`) ne copie
   * que les images.
   */
  async stageForRender(
    d: ClipProjectV2,
    workDir: string,
    o: { audio?: boolean } = {},
  ): Promise<Record<string, string>> {
    const refs = renderAssets(d, o);
    const ids = [...refs.image, ...refs.audio, ...refs.video];
    const out: Record<string, string> = {};
    const missing: string[] = [];
    for (const id of ids) {
      const r = this.row(id);
      if (!r) {
        missing.push(id);
        continue;
      }
      const name = `asset-${id}.${r.format}`;
      const dest = path.join(workDir, name);
      try {
        await copyFile(toAbs(this.ctx.config.paths.storage, r.rel_path), dest);
        // Copie revérifiée (vidéos : empreinte en flux, jamais le fichier entier en mémoire).
        const ok =
          r.kind === 'video'
            ? (await stat(dest)).size === r.size_bytes &&
              (await sha256Stream(dest)) === r.file_sha256
            : await readFile(dest).then(
                (b) => b.length === r.size_bytes && sha256(b) === r.file_sha256,
              );
        if (!ok) {
          await rm(dest, { force: true });
          missing.push(id);
          continue;
        }
      } catch {
        missing.push(id);
        continue;
      }
      out[id] = name;
    }
    if (missing.length) {
      throw new AppError(
        'ASSET_MISSING',
        `Média(s) de la bibliothèque manquant(s) ou altéré(s) : ${missing.length}. Réimportez-les ou retirez-les du clip.`,
        { details: { assetIds: missing } },
      );
    }
    return out;
  }

  /**
   * Entrées du plan de rendu : médias UTILISÉS (`renderAssets`), présents en base ET sur le
   * disque, empreinte conforme (revérifiée à la copie). Un média absent n'y figure pas : le plan le refuse
   * explicitement (`ASSET_MISSING`).
   */
  async planInputs(d: ClipProjectV2): Promise<
    Record<
      string,
      {
        kind: AssetKind;
        file: string;
        sha256: string;
        durationMs: number | null;
        hasAudio?: boolean;
      }
    >
  > {
    const refs = renderAssets(d);
    const out: Record<
      string,
      {
        kind: AssetKind;
        file: string;
        sha256: string;
        durationMs: number | null;
        hasAudio?: boolean;
      }
    > = {};
    for (const id of [...refs.image, ...refs.audio, ...refs.video]) {
      const r = this.row(id);
      // Seul le fichier normalisé sert au rendu (l'aperçu ou la vignette n'y sont pas utilisés).
      if (!r || !(await this.fileMatches(r.rel_path, r.file_sha256))) continue;
      out[id] = {
        kind: r.kind,
        file: `asset-${id}.${r.format}`,
        sha256: r.file_sha256,
        durationMs: r.duration_ms,
        ...(r.kind === 'video' ? { hasAudio: r.has_audio === 1 } : {}),
      };
    }
    return out;
  }

  /** Durées des sons (ms) : nécessaires au plan de rendu et à l'aperçu. */
  audioDurations(ids: readonly string[]): Record<string, number> {
    const out: Record<string, number> = {};
    const q = this.ctx.db.prepare(
      `SELECT duration_ms FROM media_assets WHERE id = ? AND kind = 'audio'`,
    );
    for (const id of ids) {
      const r = q.get(id) as { duration_ms: number } | undefined;
      if (r) out[id] = r.duration_ms;
    }
    return out;
  }

  /* ----------------------------- Démarrage ----------------------------- */

  /** Imports interrompus et fichiers orphelins (sans ligne en base) : retirés au démarrage. */
  async recover(): Promise<void> {
    await rm(this.incoming, { recursive: true, force: true });
    let shards: string[];
    try {
      shards = await readdir(this.dir);
    } catch {
      return;
    }
    const known = new Set(
      (
        this.ctx.db.prepare('SELECT rel_path, preview_rel_path FROM media_assets').all() as {
          rel_path: string;
          preview_rel_path: string | null;
        }[]
      ).flatMap((r) => [r.rel_path, r.preview_rel_path].filter(Boolean) as string[]),
    );
    for (const shard of shards) {
      if (!/^[0-9a-f]{2}$/u.test(shard)) continue;
      for (const f of await readdir(path.join(this.dir, shard))) {
        const rel = `assets/${shard}/${f}`;
        if (!known.has(rel)) {
          await rm(path.join(this.dir, shard, f), { force: true });
          this.ctx.log.warn({ file: rel }, 'Fichier orphelin de la bibliothèque retiré');
        }
      }
    }
  }
}
