/**
 * Apprentissage du style de montage (étape 10).
 *
 * Trois sources, toutes LOCALES (aucun envoi à un service externe, aucun appel payant) :
 *  - vidéos de référence montées (même d'autres créateurs) : mesures FFmpeg agrégées ;
 *  - paires brut + montage : en plus, alignement sonore des plans ;
 *  - décisions du créateur dans l'éditeur (document de montage exact).
 *
 * Règles :
 *  - on n'apprend QUE des caractéristiques stylistiques mesurables (catalogue) ; aucun contenu,
 *    dialogue, image ni événement d'une référence n'est conservé ;
 *  - apprendre crée un BROUILLON (nouvelle version) ; une version validée n'est jamais modifiée et
 *    seule une version validée par le créateur est appliquée ;
 *  - une valeur réglée à la main n'est jamais remplacée par l'apprentissage.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import {
  FEATURE_KEYS,
  STYLE_FEATURES,
  STYLE_GROUP_LABELS,
  StyleFeaturesSchema,
  alignShots,
  dominantContentType,
  editFeatures,
  editorObservation,
  learnFeatures,
  pairObservation,
  pairStructure,
  projectDefaults,
  referenceObservation,
  selectProfile,
  shotsFromCuts,
  suggestFeatures,
  type FeatureKey,
  type ProjectStyleDefaults,
  type StyleFeatures,
  type StyleHints,
  type StyleObservation,
  type ValidatedProfileRef,
} from '@acs/style';
import { loadGameProfile, stableHash } from '@acs/editorial';
import {
  audioEnvelope,
  extractFrame,
  fingerprintFile,
  probeMedia,
  scanAudioStyle,
  scanVideoStyle,
} from '@acs/media';
import { AppError, SUPPORTED_EXTENSIONS } from '@acs/shared';
import type { AnalysisService } from '../analysis/service';
import type { EditService } from '../clips/edits';
import type { AppContext } from '../context';
import type { JobHandler, JobHandlerContext, JobRunner } from '../jobs/runner';
import type { JobDto } from '../recordings/repository';
import {
  StyleRepository,
  type StyleProfileRow,
  type StyleReferenceRow,
  type StyleTargetType,
  type StyleVersionRow,
} from './repository';
import { checkUploadName, DISK_MARGIN_BYTES, ReferenceStore } from './reference-store';

/** Vidéos montées acceptées en référence (le navigateur et le serveur filtrent pareil). */
export const REFERENCE_EXTENSIONS = ['.mp4', '.mov', '.m4v'] as const;
/** Vidéo brute d'une paire : tous les formats d'enregistrement pris en charge. */
export const RAW_EXTENSIONS = SUPPORTED_EXTENSIONS;

export const STYLE_ANALYZER_VERSION = 'style-v1';
/** Version des miniatures de référence (incrémentée si leur rendu change : nouveau fichier). */
export const REFERENCE_THUMBNAIL_VERSION = 1;
const THUMBNAIL_WIDTH = 360;

const TARGETS = ['gaming', 'just_chatting', 'reaction', 'podcast', 'irl', 'mixed'] as const;
const RequestId = z.string().min(8).max(100);

export const CreateProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    contentTypes: z.array(z.enum(TARGETS)).max(6).default([]),
    /** Profil propre à un jeu (profil de jeu existant) : s'applique à ses passages de jeu. */
    gameId: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,63}$/u)
      .nullable()
      .optional(),
  })
  .strict();
export const UpdateProfileSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    contentTypes: z.array(z.enum(TARGETS)).max(6).optional(),
    archived: z.boolean().optional(),
  })
  .strict();
export const LearnSchema = z.object({ requestId: RequestId }).strict();
export const EditDraftSchema = z
  .object({
    requestId: RequestId,
    /** Version sur laquelle l'édition a été faite (concurrence optimiste). */
    baseVersion: z.number().int().min(0),
    set: z.record(z.string(), z.union([z.number(), z.boolean(), z.string().max(40)])).default({}),
    clear: z.array(z.string()).max(64).default([]),
  })
  .strict();
export const RejectSchema = z
  .object({ requestId: RequestId, version: z.number().int().min(1) })
  .strict();
export const ValidateSchema = z
  .object({
    requestId: RequestId,
    version: z.number().int().min(1),
    /** Empreinte des valeurs AFFICHÉES : on valide exactement ce que le créateur a vu. */
    featuresHash: z.string().length(64),
  })
  .strict();
/** Paramètres d'un téléversement de vidéo montée (le corps est le fichier lui-même). */
export const UploadReferenceQuery = z
  .object({
    name: z.string().min(1).max(200),
    label: z.string().trim().min(1).max(120).optional(),
    profileId: z.string().min(1).max(64).optional(),
  })
  .strict();
const Ms = z.coerce
  .number()
  .int()
  .min(0)
  .max(48 * 3600 * 1000);
/** Vidéo brute : fichier entier, ou seulement l'extrait [startMs, endMs[ conservé. */
export const UploadRawQuery = z
  .object({ name: z.string().min(1).max(200), startMs: Ms.optional(), endMs: Ms.optional() })
  .strict()
  .refine((q) => (q.startMs === undefined) === (q.endMs === undefined), {
    message: 'un extrait exige un début ET une fin',
  })
  .refine((q) => q.startMs === undefined || q.endMs! - q.startMs >= 1000, {
    message: 'l’extrait doit durer au moins 1 s',
  });
export const UpdateReferenceSchema = z
  .object({
    label: z.string().trim().min(1).max(120).optional(),
    profileId: z.string().min(1).max(64).nullable().optional(),
    contentType: z.enum(TARGETS).nullable().optional(),
  })
  .strict();

const JobParams = z.object({ referenceId: z.uuid() }).strict();

const parse = <T extends z.ZodType>(schema: T, data: unknown): z.output<T> => {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw new AppError('VALIDATION_FAILED', 'Requête invalide', {
      details: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
};

export const featuresHash = (f: StyleFeatures) => stableHash(f);

/** Durée connue d'une référence : sonde à l'import, sinon résumé de sa dernière analyse. */
function referenceDuration(r: StyleReferenceRow): number | null {
  if (r.durationMs !== null) return r.durationMs;
  const d = (r.analysis?.['summary'] as { durationMs?: unknown } | undefined)?.durationMs;
  return typeof d === 'number' ? d : null;
}

/** Vue publique d'une référence : jamais de chemin complet (seulement le nom du fichier). */
export function publicReference(r: StyleReferenceRow) {
  return {
    id: r.id,
    kind: r.kind,
    label: r.label,
    fileName: r.fileName,
    rawFileName: r.rawFileName,
    /** `managed` : copie téléversée dans le stockage ; `external` : ancien import par chemin. */
    storage: r.sourceStorage,
    sizeBytes: r.sizeBytes,
    raw: r.rawPath
      ? {
          fileName: r.rawFileName,
          storage: r.rawStorage,
          sizeBytes: r.rawSizeBytes,
          offsetMs: r.rawOffsetMs,
          durationMs: r.rawDurationMs,
        }
      : null,
    contentType: r.contentType,
    profileId: r.profileId,
    status: r.status,
    analyzerVersion: r.analyzerVersion,
    analysis: r.analysis,
    error: r.errorCode ? { code: r.errorCode, message: r.errorMessage } : null,
    durationMs: referenceDuration(r),
    width: r.width,
    height: r.height,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export class StyleService {
  readonly repo: StyleRepository;
  readonly store: ReferenceStore;

  /** Miniatures en cours de génération : une seule extraction par fichier à la fois. */
  private readonly thumbnails = new Map<string, Promise<string>>();

  constructor(
    private readonly ctx: AppContext,
    private readonly runnerRef: () => JobRunner,
    private readonly analysis: AnalysisService,
    private readonly edits: () => EditService,
  ) {
    this.repo = new StyleRepository(ctx.db);
    this.store = new ReferenceStore(
      ctx.config.paths.storage,
      ctx.config.tools.ffmpeg,
      ctx.config.styleReferences.maxBytes,
    );
  }

  recover(): number {
    void this.store.cleanupIncoming().catch((err: unknown) => {
      this.ctx.log.warn({ err }, 'Nettoyage des téléversements interrompus impossible');
    });
    return this.repo.recoverStale();
  }

  /* ------------------------------ Catalogue ------------------------------ */

  catalog() {
    return {
      groups: STYLE_GROUP_LABELS,
      features: FEATURE_KEYS.map((key) => ({ key, ...STYLE_FEATURES[key] })),
    };
  }

  /* ------------------------------ Profils ------------------------------ */

  private profileRow(id: string): StyleProfileRow {
    const p = this.repo.profile(id);
    if (!p) throw new AppError('NOT_FOUND', 'Profil de style introuvable');
    return p;
  }

  /** Version validée active (dernière validation), ou null. */
  private active(profileId: string): StyleVersionRow | null {
    const v = this.repo.latestValidation(profileId);
    return v ? this.repo.version(profileId, v.version) : null;
  }

  /** Brouillon en attente : dernière version non refusée, si elle n'est pas la version validée. */
  private pendingDraft(profileId: string, active: StyleVersionRow | null) {
    const usable = this.repo.latestUsableVersion(profileId);
    return usable && usable.version !== active?.version ? usable : null;
  }

  private summary(p: StyleProfileRow) {
    const active = this.active(p.id);
    const latest = this.repo.latestVersion(p.id);
    const validation = this.repo.latestValidation(p.id);
    return {
      ...p,
      activeVersion: active?.version ?? null,
      validatedAt: validation?.createdAt ?? null,
      latestVersion: latest?.version ?? null,
      /** Un brouillon attend une validation (ni validé ni refusé). */
      draftPending: this.pendingDraft(p.id, active) !== null,
      references: this.repo.listReferences().filter((r) => r.profileId === p.id).length,
      applications: this.repo.applicationCount(p.id),
    };
  }

  listProfiles() {
    return this.repo.listProfiles().map((p) => this.summary(p));
  }

  profile(id: string) {
    const p = this.profileRow(id);
    const active = this.active(id);
    const draft = this.pendingDraft(id, active);
    const rejected = this.repo.rejectedVersions(id);
    const changes = draft
      ? FEATURE_KEYS.filter(
          (k) =>
            JSON.stringify(draft.features[k] ?? null) !==
            JSON.stringify(active?.features[k] ?? null),
        )
      : [];
    return {
      profile: this.summary(p),
      active: active ? { ...active, hash: active.featuresHash } : null,
      draft: draft ? { ...draft, hash: draft.featuresHash } : null,
      /** Caractéristiques que le brouillon change par rapport à la version validée. */
      changes,
      versions: this.repo.versions(id).map((v) => ({
        version: v.version,
        origin: v.origin,
        basedOnVersion: v.basedOnVersion,
        createdAt: v.createdAt,
        validated: this.repo.validations(id).some((x) => x.version === v.version),
        rejected: rejected.has(v.version),
      })),
      references: this.repo
        .listReferences()
        .filter((r) => r.profileId === id)
        .map(publicReference),
    };
  }

  async createProfile(body: unknown) {
    const b = parse(CreateProfileSchema, body);
    const gameId = b.gameId ?? null;
    if (gameId) {
      // Le jeu doit exister (profils de jeu du projet) ; un profil de jeu sert ses passages de jeu.
      await loadGameProfile(this.ctx.config.paths.profiles, gameId).catch(() => {
        throw new AppError('VALIDATION_FAILED', `Jeu inconnu : ${gameId}`);
      });
      if (b.contentTypes.some((t) => t !== 'gaming')) {
        throw new AppError(
          'VALIDATION_FAILED',
          'Un profil propre à un jeu ne s’applique qu’aux passages de jeu (type Gaming)',
        );
      }
    }
    const id = randomUUID();
    this.repo.insertProfile({
      id,
      name: b.name,
      contentTypes: gameId ? ['gaming'] : b.contentTypes,
      gameId,
    });
    return this.profile(id);
  }

  updateProfile(id: string, body: unknown) {
    const b = parse(UpdateProfileSchema, body);
    const p = this.profileRow(id);
    if (
      p.builtin &&
      b.contentTypes &&
      JSON.stringify(b.contentTypes) !== JSON.stringify(p.contentTypes)
    ) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Les types d’un profil fourni ne changent pas : créez un profil personnalisé',
      );
    }
    this.repo.updateProfile(id, {
      name: b.name ?? p.name,
      contentTypes: b.contentTypes ?? p.contentTypes,
      archived: b.archived ?? p.archived,
    });
    return this.profile(id);
  }

  private nextVersion(profileId: string) {
    return (this.repo.latestVersion(profileId)?.version ?? 0) + 1;
  }

  /** Observations utilisables pour un profil : références associées + projets du même format. */
  async observations(profileId: string): Promise<{
    observations: StyleObservation[];
    evidence: {
      references: string[];
      projects: string[];
      changedByCreator: Partial<Record<FeatureKey, number>>;
    };
  }> {
    const p = this.profileRow(profileId);
    const observations: StyleObservation[] = [];
    const references: string[] = [];
    // Analyse locale (références analysées) et analyse visuelle (dernière réussie, PR D).
    for (const r of this.repo.allReferencesForProfile(profileId)) {
      const o =
        r.status === 'analyzed'
          ? (r.analysis?.['observation'] as StyleObservation | undefined)
          : undefined;
      const v = this.visionObservation(r.id);
      if (o) observations.push(o);
      if (v) observations.push(v);
      if (o || v) references.push(r.id);
    }
    const projects: string[] = [];
    const changedByCreator: Partial<Record<FeatureKey, number>> = {};
    for (const pr of this.repo.editedProjects()) {
      let head;
      let initial;
      try {
        head = this.edits().head(pr.projectId).doc;
        initial = this.edits().docAt(pr.projectId, 1).doc;
      } catch {
        continue; // journal illisible : ignoré, jamais inventé
      }
      const type = await this.contentTypeOf(pr.recordingId, head.origin.proposalBounds);
      // Profil de jeu : seulement les passages de jeu des enregistrements de CE jeu.
      const matches = p.gameId
        ? type === 'gaming' && this.repo.recordingGame(pr.recordingId) === p.gameId
        : p.contentTypes.includes('mixed') || p.contentTypes.includes(type as StyleTargetType);
      if (!matches) continue;
      const o = editorObservation(pr.projectId, head, initial);
      observations.push({ source: o.source, sourceId: o.sourceId, values: o.values });
      projects.push(pr.projectId);
      for (const k of o.changed) changedByCreator[k] = (changedByCreator[k] ?? 0) + 1;
    }
    return { observations, evidence: { references, projects, changedByCreator } };
  }

  /**
   * Apprend un nouveau BROUILLON depuis les observations. La version validée reste intacte ; les
   * valeurs manuelles du dernier état sont conservées. Rien de nouveau : aucune version créée.
   */
  async learn(profileId: string, body: unknown) {
    const b = parse(LearnSchema, body);
    this.profileRow(profileId);
    const replay = this.repo.versionByRequest(b.requestId);
    if (replay) {
      if (replay.profileId !== profileId)
        throw new AppError('IDEMPOTENCY_MISMATCH', 'Identifiant déjà utilisé');
      return { created: false, ...this.profile(profileId) };
    }
    const { observations, evidence } = await this.observations(profileId);
    if (!observations.length) {
      throw new AppError(
        'NOT_READY',
        'Rien à apprendre : associez une référence analysée à ce profil, ou modifiez des clips de ce format dans l’éditeur',
      );
    }
    // Base : dernière version non refusée (les valeurs manuelles y sont conservées). Un
    // brouillon refusé n'est jamais repris ; s'il était identique, rien n'est reproposé.
    const latest = this.repo.latestUsableVersion(profileId);
    const { features } = suggestFeatures(latest?.features ?? null, learnFeatures(observations));
    StyleFeaturesSchema.parse(features);
    const hash = featuresHash(features);
    const newest = this.repo.latestVersion(profileId);
    if ((latest && latest.featuresHash === hash) || newest?.featuresHash === hash)
      return { created: false, ...this.profile(profileId) };
    this.repo.insertVersion({
      profileId,
      version: this.nextVersion(profileId),
      features,
      featuresHash: hash,
      origin: 'learned',
      basedOnVersion: latest?.version ?? null,
      evidence: { ...evidence, observations: observations.length },
      requestId: b.requestId,
    });
    return { created: true, ...this.profile(profileId) };
  }

  /** Modification manuelle : nouvelle version (brouillon), sur la dernière version connue. */
  editDraft(profileId: string, body: unknown) {
    const b = parse(EditDraftSchema, body);
    this.profileRow(profileId);
    const replay = this.repo.versionByRequest(b.requestId);
    if (replay) {
      if (replay.profileId !== profileId)
        throw new AppError('IDEMPOTENCY_MISMATCH', 'Identifiant déjà utilisé');
      return this.profile(profileId);
    }
    const latest = this.repo.latestVersion(profileId);
    if ((latest?.version ?? 0) !== b.baseVersion) {
      throw new AppError('VERSION_CONFLICT', 'Le profil a changé entre-temps : rechargez-le', {
        details: { latestVersion: latest?.version ?? 0 },
      });
    }
    // Les valeurs d'un brouillon refusé ne sont jamais reprises.
    const base = this.repo.latestUsableVersion(profileId);
    let features: StyleFeatures;
    try {
      features = editFeatures(base?.features ?? {}, { set: b.set, clear: b.clear });
    } catch (err) {
      throw new AppError('VALIDATION_FAILED', err instanceof Error ? err.message : String(err));
    }
    StyleFeaturesSchema.parse(features);
    this.repo.insertVersion({
      profileId,
      version: this.nextVersion(profileId),
      features,
      featuresHash: featuresHash(features),
      origin: 'manual',
      basedOnVersion: base?.version ?? null,
      evidence: { set: Object.keys(b.set), clear: b.clear },
      requestId: b.requestId,
    });
    return this.profile(profileId);
  }

  /** Validation explicite d'une version, telle qu'affichée (empreinte vérifiée). */
  validate(profileId: string, body: unknown) {
    const b = parse(ValidateSchema, body);
    this.profileRow(profileId);
    const replay = this.repo.validationByRequest(b.requestId);
    if (replay) {
      if (replay.profileId !== profileId || replay.version !== b.version) {
        throw new AppError(
          'IDEMPOTENCY_MISMATCH',
          'Identifiant déjà utilisé pour une autre validation',
        );
      }
      return this.profile(profileId);
    }
    const v = this.repo.version(profileId, b.version);
    if (!v) throw new AppError('NOT_FOUND', 'Version introuvable');
    if (this.repo.rejectedVersions(profileId).has(v.version)) {
      throw new AppError(
        'PRECONDITION_FAILED',
        'Cette version a été refusée : elle ne peut pas être validée',
      );
    }
    if (v.featuresHash !== b.featuresHash) {
      throw new AppError(
        'PRECONDITION_FAILED',
        'Les valeurs affichées ne sont pas celles de cette version : rechargez le profil',
      );
    }
    if (Object.keys(v.features).length === 0) {
      throw new AppError('VALIDATION_FAILED', 'Un profil vide ne peut pas être validé');
    }
    this.repo.insertValidation({
      profileId,
      version: v.version,
      featuresHash: v.featuresHash,
      requestId: b.requestId,
    });
    this.ctx.log.info({ profileId, version: v.version }, 'Profil de style validé');
    return this.profile(profileId);
  }

  /**
   * Refus explicite du brouillon en attente : il n'est ni appliqué ni repris ; la version
   * validée (s'il y en a une) reste celle appliquée. Rien n'est effacé (journal en ajout seul).
   */
  reject(profileId: string, body: unknown) {
    const b = parse(RejectSchema, body);
    this.profileRow(profileId);
    const replay = this.repo.rejectionByRequest(b.requestId);
    if (replay) {
      if (replay.profileId !== profileId || replay.version !== b.version)
        throw new AppError('IDEMPOTENCY_MISMATCH', 'Identifiant déjà utilisé pour un autre refus');
      return this.profile(profileId);
    }
    const draft = this.pendingDraft(profileId, this.active(profileId));
    if (!draft || draft.version !== b.version) {
      throw new AppError(
        'PRECONDITION_FAILED',
        'Seul le brouillon en attente peut être refusé : rechargez le profil',
      );
    }
    this.repo.insertRejection({ profileId, version: b.version, requestId: b.requestId });
    this.ctx.log.info({ profileId, version: b.version }, 'Brouillon de style refusé');
    return this.profile(profileId);
  }

  /* ------------------------------ Application ------------------------------ */

  private async contentTypeOf(
    recordingId: string,
    range: { srcStartMs: number; srcEndMs: number },
  ) {
    // Sans transcription ni segmentation : hypothèse historique (gaming).
    const segments = await this.analysis
      .inputs(recordingId)
      .then((i) => i.validContentSegments)
      .catch(() => null);
    return dominantContentType(segments, range);
  }

  validatedProfiles(): ValidatedProfileRef[] {
    const out: ValidatedProfileRef[] = [];
    for (const p of this.repo.listProfiles()) {
      if (p.archived) continue;
      const val = this.repo.latestValidation(p.id);
      const v = val ? this.repo.version(p.id, val.version) : null;
      if (val && v) {
        out.push({
          profileId: p.id,
          version: v.version,
          contentTypes: p.contentTypes,
          validatedAt: val.createdAt,
          features: v.features,
          gameId: p.gameId,
        });
      }
    }
    return out;
  }

  /**
   * Style à appliquer à un nouveau projet : profil VALIDÉ du format de l'extrait (sinon Mixte).
   * Aucun profil validé : null (création strictement identique à celle d'avant l'étape 10).
   */
  async styleFor(
    recordingId: string,
    range: { srcStartMs: number; srcEndMs: number },
  ): Promise<{
    profileId: string;
    version: number;
    contentType: string;
    defaults: ProjectStyleDefaults;
    hints: StyleHints;
  } | null> {
    const profiles = this.validatedProfiles();
    if (!profiles.length) return null;
    const type = await this.contentTypeOf(recordingId, range);
    const chosen = selectProfile(profiles, type, this.repo.recordingGame(recordingId));
    if (!chosen) return null;
    return {
      profileId: chosen.profileId,
      version: chosen.version,
      contentType: type,
      ...projectDefaults(chosen.features),
    };
  }

  recordApplication(
    projectId: string,
    s: {
      profileId: string;
      version: number;
      contentType: string;
      defaults: ProjectStyleDefaults;
      hints: StyleHints;
    },
  ) {
    this.repo.insertApplication({
      projectId,
      profileId: s.profileId,
      version: s.version,
      contentType: s.contentType,
      applied: { defaults: s.defaults, hints: s.hints },
    });
  }

  projectStyle(projectId: string) {
    const a = this.repo.application(projectId);
    if (!a) return { applied: false as const };
    const p = this.repo.profile(a.profileId);
    const { applied: values, ...rest } = a;
    return { applied: true as const, profileName: p?.name ?? a.profileId, ...rest, values };
  }

  /* ------------------------------ Références ------------------------------ */

  /** Ligne de la référence, chemins des copies gérées RÉSOLUS dans le stockage. */
  /** Ligne d'une référence (chemins résolus) : service d'analyse visuelle (PR D). */
  referenceFor(id: string): StyleReferenceRow {
    return this.referenceRow(id);
  }

  /**
   * Observation de la dernière analyse visuelle réussie d'une référence (PR D) : branchée par
   * l'assemblage des services ; absente, aucune observation visuelle.
   */
  visionObservation: (referenceId: string) => StyleObservation | null = () => null;

  private referenceRow(id: string): StyleReferenceRow {
    const r = this.repo.reference(id);
    if (!r) throw new AppError('NOT_FOUND', 'Référence introuvable');
    return {
      ...r,
      sourcePath: r.sourceStorage === 'managed' ? this.store.abs(r.sourcePath) : r.sourcePath,
      rawPath: r.rawPath && r.rawStorage === 'managed' ? this.store.abs(r.rawPath) : r.rawPath,
    };
  }

  listReferences() {
    return this.repo.listReferences().map(publicReference);
  }

  reference(id: string) {
    return publicReference(this.referenceRow(id));
  }

  private async probeOrReject(file: string) {
    try {
      return await probeMedia(this.ctx.config.tools.ffprobe, file);
    } catch (err) {
      throw new AppError('MEDIA_UNSUPPORTED', 'Fichier illisible : ce n’est pas une vidéo valide', {
        cause: err,
      });
    }
  }

  /**
   * Téléverse une vidéo MONTÉE : copie reçue en flux dans le stockage géré (l'original de
   * l'utilisateur n'est jamais touché), sondée, dédupliquée (même fichier déjà importé :
   * renvoyé tel quel), puis enregistrée « en attente » d'analyse.
   */
  async uploadReference(
    stream: Readable,
    query: unknown,
    declaredBytes: number | undefined,
    signal?: AbortSignal,
  ) {
    let q: z.output<typeof UploadReferenceQuery>;
    let name: string;
    try {
      q = parse(UploadReferenceQuery, query);
      name = checkUploadName(q.name, REFERENCE_EXTENSIONS);
      if (q.profileId) this.profileRow(q.profileId);
    } catch (err) {
      stream.resume();
      throw err;
    }
    const ext = path.extname(name).toLowerCase();
    const received = await this.store.receive(stream, declaredBytes, ext, signal);
    let adopted = false;
    try {
      const info = await this.probeOrReject(received.file);
      if (!info.video) {
        throw new AppError('MEDIA_UNSUPPORTED', 'Ce fichier n’a pas de piste vidéo');
      }
      const fp = (await fingerprintFile(received.file)).hash;
      const existing = this.repo.referenceByFingerprint(fp);
      if (existing) return { created: false, reference: publicReference(existing) };
      const id = randomUUID();
      const rel = await this.store.adopt(received.file, id, 'edited', ext);
      adopted = true;
      this.repo.insertReference({
        id,
        kind: 'edited',
        label: q.label ?? name.slice(0, 120),
        sourcePath: rel,
        fileName: name,
        fingerprint: fp,
        rawPath: null,
        rawFileName: null,
        rawFingerprint: null,
        contentType: null,
        profileId: q.profileId ?? null,
        durationMs: info.durationSec ? Math.round(info.durationSec * 1000) : null,
        width: info.video.width ?? null,
        height: info.video.height ?? null,
        sourceStorage: 'managed',
        sizeBytes: received.sizeBytes,
      });
      this.ctx.log.info({ referenceId: id, sizeBytes: received.sizeBytes }, 'Référence téléversée');
      return { created: true, reference: this.reference(id) };
    } finally {
      if (!adopted) await this.store.discard(received.file);
    }
  }

  private assertIdle(r: StyleReferenceRow) {
    if (r.status === 'analyzing') {
      throw new AppError(
        'CONFLICT',
        'Analyse en cours : attendez sa fin avant de modifier les fichiers',
      );
    }
  }

  /**
   * Associe une vidéo BRUTE (facultative) à une référence montée : fichier entier, ou seulement
   * l'extrait choisi (le reste n'est pas conservé). Remplace la vidéo brute précédente.
   */
  async attachRaw(
    id: string,
    stream: Readable,
    query: unknown,
    declaredBytes: number | undefined,
    signal?: AbortSignal,
  ) {
    let q: z.output<typeof UploadRawQuery>;
    let name: string;
    let r: StyleReferenceRow;
    try {
      r = this.referenceRow(id);
      this.assertIdle(r);
      q = parse(UploadRawQuery, query);
      name = checkUploadName(q.name, RAW_EXTENSIONS);
      const edited = await this.probeOrReject(r.sourcePath).catch(() => {
        throw new AppError('MEDIA_NOT_FOUND', 'Vidéo montée de la référence introuvable');
      });
      if (!edited.audioTracks.length) {
        throw new AppError(
          'MEDIA_UNSUPPORTED',
          'La vidéo montée n’a pas de son : impossible de l’aligner sur une vidéo brute',
        );
      }
    } catch (err) {
      stream.resume();
      throw err;
    }
    const ext = path.extname(name).toLowerCase();
    const received = await this.store.receive(stream, declaredBytes, ext, signal);
    let kept: { file: string; sizeBytes: number } | null = null;
    let adopted = false;
    try {
      const info = await this.probeOrReject(received.file);
      if (!info.audioTracks.length) {
        throw new AppError(
          'MEDIA_UNSUPPORTED',
          'La vidéo brute n’a pas de son : l’alignement avec le montage se fait sur le son',
        );
      }
      const totalMs = Math.round((info.durationSec ?? 0) * 1000);
      let offsetMs: number | null = null;
      let durationMs: number | null = null;
      if (q.startMs !== undefined && q.endMs !== undefined) {
        if (totalMs && q.startMs >= totalMs - 1000) {
          throw new AppError(
            'VALIDATION_FAILED',
            'Le début de l’extrait dépasse la fin de la vidéo brute',
          );
        }
        const endMs = totalMs ? Math.min(q.endMs, totalMs) : q.endMs;
        // Taille estimée de l'extrait (débit moyen) : vérifiée avant d'écrire.
        if (totalMs) {
          await this.store.assertSpace(
            Math.ceil((received.sizeBytes * (endMs - q.startMs)) / totalMs),
          );
        }
        kept = await this.store.excerpt(received.file, q.startMs, endMs, signal);
        offsetMs = q.startMs;
        durationMs = endMs - q.startMs;
      } else {
        kept = received;
      }
      const fp = (await fingerprintFile(kept.file)).hash;
      if (fp === r.fingerprint) {
        throw new AppError(
          'VALIDATION_FAILED',
          'La vidéo brute et la vidéo montée doivent être deux fichiers différents',
        );
      }
      const rel = await this.store.adopt(kept.file, id, `raw-${randomUUID().slice(0, 8)}`, ext);
      adopted = true;
      const previous = this.repo.reference(id);
      this.repo.setReferenceRaw(id, {
        rel,
        fileName: name,
        fingerprint: fp,
        sizeBytes: kept.sizeBytes,
        offsetMs,
        durationMs,
      });
      if (previous?.rawStorage === 'managed') await this.store.remove(previous.rawPath);
      this.ctx.log.info(
        { referenceId: id, sizeBytes: kept.sizeBytes, excerpt: offsetMs !== null },
        'Vidéo brute associée à la référence',
      );
      return { reference: this.reference(id) };
    } finally {
      await this.store.discard(received.file);
      if (kept && kept.file !== received.file && !adopted) await this.store.discard(kept.file);
    }
  }

  /** Retire la vidéo brute (la référence montée est conservée). */
  async removeRaw(id: string) {
    const r = this.repo.reference(id);
    if (!r) throw new AppError('NOT_FOUND', 'Référence introuvable');
    this.assertIdle(r);
    if (!r.rawPath) throw new AppError('NOT_FOUND', 'Aucune vidéo brute associée');
    this.repo.setReferenceRaw(id, null);
    // Copie gérée supprimée ; un ancien fichier seulement référencé n'est jamais touché.
    if (r.rawStorage === 'managed') await this.store.remove(r.rawPath);
    return { reference: this.reference(id) };
  }

  /** Espace occupé par les copies gérées, espace libre et plafond d'un téléversement. */
  async storageUsage() {
    const u = this.repo.managedUsage();
    return {
      editedBytes: u.editedBytes,
      rawBytes: u.rawBytes,
      totalBytes: u.editedBytes + u.rawBytes,
      managedReferences: u.managed,
      externalReferences: u.external,
      freeBytes: await this.store.freeBytes(),
      marginBytes: DISK_MARGIN_BYTES,
      maxUploadBytes: this.store.maxBytes,
      editedExtensions: REFERENCE_EXTENSIONS,
      rawExtensions: RAW_EXTENSIONS,
    };
  }

  /**
   * Miniature d'une référence : UNE image extraite localement de la vidéo montée (jamais
   * transmise ailleurs que cette interface locale), mise en cache dans `processing/` (cache
   * régénérable : le nettoyage peut l'effacer, elle est alors recréée à la demande).
   */
  async thumbnail(id: string): Promise<string> {
    const r = this.referenceRow(id);
    const dir = path.join(this.ctx.config.paths.processing, 'style-references');
    const out = path.join(
      dir,
      `${r.id}-${r.fingerprint.slice(0, 16)}-t${REFERENCE_THUMBNAIL_VERSION}.jpg`,
    );
    if (existsSync(out)) return out;
    const pending = this.thumbnails.get(out);
    if (pending) return pending;
    const job = (async () => {
      try {
        await access(r.sourcePath);
      } catch {
        throw new AppError('MEDIA_NOT_FOUND', 'Fichier de référence introuvable');
      }
      const info = await probeMedia(this.ctx.config.tools.ffprobe, r.sourcePath);
      const durationMs = Math.round((info.durationSec ?? 0) * 1000);
      if (!info.video?.width || !info.video.height) {
        throw new AppError('MEDIA_UNSUPPORTED', 'Dimensions de la vidéo inconnues');
      }
      // Image représentative : un peu après le début (évite un écran noir d'ouverture).
      const atMs = Math.max(0, Math.min(Math.round(durationMs * 0.2), 3000, durationMs - 100));
      await extractFrame({
        ffmpegPath: this.ctx.config.tools.ffmpeg,
        inputPath: r.sourcePath,
        outputPath: out,
        allowedDir: dir,
        atMs,
        videoWidth: info.video.width,
        videoHeight: info.video.height,
        crop: { x: 0, y: 0, w: 1, h: 1 },
        masks: [],
        maxWidth: THUMBNAIL_WIDTH,
      });
      return out;
    })();
    this.thumbnails.set(out, job);
    try {
      return await job;
    } finally {
      this.thumbnails.delete(out);
    }
  }

  updateReference(id: string, body: unknown) {
    const b = parse(UpdateReferenceSchema, body);
    const r = this.referenceRow(id);
    if (b.profileId) this.profileRow(b.profileId);
    this.repo.updateReference(id, {
      label: b.label ?? r.label,
      profileId: b.profileId === undefined ? r.profileId : b.profileId,
      contentType: b.contentType === undefined ? r.contentType : b.contentType,
    });
    return this.reference(id);
  }

  /**
   * Retire la référence : ses COPIES gérées (montée, brute) et sa miniature sont supprimées ;
   * un fichier seulement référencé (ancien import) et les originaux ne sont jamais touchés.
   */
  async deleteReference(id: string) {
    const r = this.repo.reference(id);
    if (!r) throw new AppError('NOT_FOUND', 'Référence introuvable');
    this.assertIdle(r);
    this.repo.deleteReference(id);
    if (r.sourceStorage === 'managed') await this.store.remove(r.sourcePath);
    if (r.rawStorage === 'managed') await this.store.remove(r.rawPath);
    const thumbs = path.join(this.ctx.config.paths.processing, 'style-references');
    for (const f of await readdir(thumbs).catch(() => [] as string[])) {
      if (f.startsWith(`${id}-`)) await rm(path.join(thumbs, f), { force: true });
    }
  }

  analyzeReference(id: string): { job: JobDto; reference: ReturnType<typeof publicReference> } {
    const r = this.referenceRow(id);
    if (r.status === 'analyzing') {
      throw new AppError('CONFLICT', 'Analyse déjà en cours');
    }
    const { job } = this.runnerRef().enqueue({
      type: 'analyze_style_reference',
      lane: 'heavy',
      targetKey: `style_reference:${id}`,
      recordingId: null,
      params: { referenceId: id },
    });
    this.repo.setReferenceStatus(id, { status: 'analyzing' });
    return { job, reference: this.reference(id) };
  }

  handlers(): { analyze_style_reference: JobHandler } {
    return { analyze_style_reference: (job, hctx) => this.runJob(job, hctx) };
  }

  private async assertUnchanged(file: string, fp: string) {
    try {
      if ((await fingerprintFile(file)).hash !== fp) {
        throw new AppError(
          'MEDIA_SOURCE_CHANGED',
          'Le fichier a été modifié depuis son import : ré-importez-le',
        );
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('MEDIA_NOT_FOUND', 'Fichier de référence introuvable');
    }
  }

  private async runJob(job: JobDto, { signal, reportProgress }: JobHandlerContext) {
    const { referenceId } = JobParams.parse(job.params);
    const r = this.referenceRow(referenceId);
    try {
      await this.assertUnchanged(r.sourcePath, r.fingerprint);
      if (r.rawPath && r.rawFingerprint) await this.assertUnchanged(r.rawPath, r.rawFingerprint);
      const ff = this.ctx.config.tools.ffmpeg;
      const info = await probeMedia(this.ctx.config.tools.ffprobe, r.sourcePath);
      const durationMs = Math.round((info.durationSec ?? 0) * 1000);
      if (durationMs < 1000)
        throw new AppError('MEDIA_UNSUPPORTED', 'Vidéo trop courte ou durée inconnue');
      if (r.durationMs === null) {
        this.repo.setReferenceMedia(r.id, {
          durationMs,
          width: info.video?.width ?? null,
          height: info.video?.height ?? null,
        });
      }
      const limits: string[] = [];
      const video = await scanVideoStyle(ff, r.sourcePath, durationMs, { signal });
      reportProgress(0.4);
      const audio = info.audioTracks.length
        ? await scanAudioStyle(ff, r.sourcePath, durationMs, { signal })
        : null;
      if (!audio) limits.push('Aucune piste audio : aucune caractéristique sonore mesurée.');
      reportProgress(0.6);
      const measures = {
        durationMs,
        width: info.video?.width ?? null,
        height: info.video?.height ?? null,
        cutsMs: video.cutsMs,
        blacks: video.blacks,
        freezes: video.freezes,
        loudness: audio?.loudness ?? null,
        silences: audio?.silences ?? [],
      };
      let observation: StyleObservation = referenceObservation(r.id, measures);
      let pair: Record<string, unknown> | null = null;
      if (r.kind === 'pair' && r.rawPath) {
        const editedEnv = await audioEnvelope(ff, r.sourcePath, { signal });
        reportProgress(0.75);
        const rawEnv = await audioEnvelope(ff, r.rawPath, { signal });
        reportProgress(0.9);
        // Plans du montage (les passages par le noir ne sont pas des plans).
        const bounds = [0, ...video.cutsMs.filter((t) => t > 0 && t < durationMs), durationMs];
        const shots: { startMs: number; endMs: number }[] = [];
        for (let i = 1; i < bounds.length; i++) {
          const s = bounds[i - 1]!;
          const e = bounds[i]!;
          if (e - s >= 100 && !video.blacks.some(([bs, be]) => s >= bs - 40 && e <= be + 40)) {
            shots.push({ startMs: s, endMs: e });
          }
        }
        const structure = pairStructure(alignShots(editedEnv, rawEnv, shots));
        const po = pairObservation(r.id, measures, structure);
        observation = { source: po.source, sourceId: po.sourceId, values: po.values };
        pair = { ...structure, reliable: po.structureReliable };
        if (!po.structureReliable) {
          limits.push(
            `Alignement insuffisant (${structure.alignedShots}/${structure.totalShots} plans retrouvés dans le brut) : structure du montage non déduite.`,
          );
        }
      }
      limits.push(
        'Non mesurable dans une vidéo : sous-titres, facecam, zooms, effets visuels et sonores, musique.',
      );
      this.repo.setReferenceStatus(r.id, {
        status: 'analyzed',
        analyzerVersion: STYLE_ANALYZER_VERSION,
        analysis: {
          observation,
          // Seulement des comptes et des durées agrégées : aucun instant, aucune image, aucun texte.
          summary: {
            durationMs,
            shots: shotsFromCuts(measures).length,
            fadesToBlack: video.blacks.length,
            freezes: video.freezes.length,
          },
          pair,
          limits,
        },
      });
      return { referenceId: r.id };
    } catch (err) {
      const aborted = signal.aborted || (err instanceof AppError && err.code === 'CANCELLED');
      this.repo.setReferenceStatus(
        r.id,
        aborted
          ? { status: 'pending' }
          : {
              status: 'failed',
              code: err instanceof AppError ? err.code : 'INTERNAL',
              message: err instanceof Error ? err.message : String(err),
            },
      );
      throw err;
    }
  }
}
