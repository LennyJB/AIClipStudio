/** Client de l'API « style de montage » (étape 10). */
import { getJson, send, type Job } from '../api';
import { uploadFile, type UploadProgress } from './upload';

export type StyleSource = 'reference' | 'pair' | 'editor' | 'vision';
export type Scalar = number | boolean | string;

export interface FeatureDef {
  key: string;
  group: string;
  label: string;
  type:
    | { kind: 'number'; min: number; max: number; unit: string; integer?: boolean }
    | { kind: 'boolean' }
    | { kind: 'enum'; options: string[] }
    | { kind: 'color' };
  measuredBy: StyleSource[];
  note?: string;
}

export interface FeatureValue {
  value: Scalar;
  origin: 'learned' | 'manual';
  samples: number;
  sources: StyleSource[];
  spread?: number;
}

export interface StyleVersion {
  version: number;
  features: Record<string, FeatureValue>;
  hash: string;
  origin: 'learned' | 'manual';
  evidence: Record<string, unknown>;
  createdAt: string;
}

export interface ProfileSummary {
  id: string;
  name: string;
  contentTypes: string[];
  /** Profil propre à un jeu (Valorant, Fortnite…) ; null : tout jeu. */
  gameId: string | null;
  builtin: boolean;
  archived: boolean;
  activeVersion: number | null;
  validatedAt: string | null;
  latestVersion: number | null;
  draftPending: boolean;
  references: number;
  applications: number;
}

export interface StyleReference {
  id: string;
  kind: 'edited' | 'pair';
  label: string;
  fileName: string;
  rawFileName: string | null;
  contentType: string | null;
  profileId: string | null;
  status: 'pending' | 'analyzing' | 'analyzed' | 'failed';
  analysis: {
    observation: { values: Record<string, Scalar> };
    summary: { durationMs: number; shots: number };
    pair: {
      alignedShots: number;
      totalShots: number;
      editorialCuts: number;
      reliable: boolean;
    } | null;
    limits: string[];
  } | null;
  error: { code: string; message: string } | null;
  /** Lus localement à l'import (ou à l'analyse) ; null si encore inconnus. */
  durationMs: number | null;
  width: number | null;
  height: number | null;
  /** `managed` : copie téléversée dans le stockage ; `external` : ancien import par chemin. */
  storage?: 'managed' | 'external';
  sizeBytes?: number | null;
  /** Vidéo brute facultative (fichier entier, ou extrait conservé). */
  raw?: {
    fileName: string | null;
    storage: 'managed' | 'external' | null;
    sizeBytes: number | null;
    offsetMs: number | null;
    durationMs: number | null;
  } | null;
  createdAt?: string;
}

export interface ReferenceStorage {
  editedBytes: number;
  rawBytes: number;
  totalBytes: number;
  managedReferences: number;
  externalReferences: number;
  freeBytes: number | null;
  marginBytes: number;
  maxUploadBytes: number;
  editedExtensions: string[];
  rawExtensions: string[];
}

type UploadOpts = { onProgress?: (p: UploadProgress) => void; signal?: AbortSignal };

export interface ProfileDetail {
  profile: ProfileSummary;
  active: StyleVersion | null;
  draft: StyleVersion | null;
  changes: string[];
  versions: {
    version: number;
    origin: string;
    createdAt: string;
    validated: boolean;
    rejected?: boolean;
  }[];
  references: StyleReference[];
  created?: boolean;
}

const rid = () => crypto.randomUUID();

/** Analyse visuelle d'une référence (PR D) : estimation locale, affichée avant tout accord. */
export interface VisionEstimate {
  estimateId: string;
  referenceId: string;
  model: string;
  pricingVersion: string;
  frames: { label: string; atMs: number; width: number; height: number; sizeBytes: number }[];
  inputTokens: number;
  maxOutputTokens: number;
  estimateUsd: number;
  maxUsd: number;
  limitUsd: number;
  expiresAt: string;
  claudeConfigured: boolean;
}

export interface VisionRun {
  id: string;
  referenceId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  model: string;
  frames: number;
  estimateUsd: number;
  acceptedMaxUsd: number;
  costUsd: number | null;
  values: Record<string, Scalar> | null;
  error: { code: string; message: string } | null;
  createdAt: string;
  finishedAt: string | null;
}

/** Profil de style appliqué à un projet de clip (lecture seule dans l'éditeur). */
export type ProjectStyle =
  | { applied: false }
  | {
      applied: true;
      profileId: string;
      profileName: string;
      version: number;
      contentType: string;
      createdAt: string;
      values: Record<string, Scalar>;
    };

export const styleApi = {
  catalog: () =>
    getJson<{ groups: Record<string, string>; features: FeatureDef[] }>('/api/style/catalog'),
  profiles: () => getJson<{ profiles: ProfileSummary[] }>('/api/style-profiles'),
  profile: (id: string) => getJson<ProfileDetail>(`/api/style-profiles/${id}`),
  createProfile: (name: string, contentTypes: string[], gameId: string | null = null) =>
    getJson<ProfileDetail>(
      '/api/style-profiles',
      send('POST', gameId ? { name, contentTypes, gameId } : { name, contentTypes }),
    ),
  learn: (id: string) =>
    getJson<ProfileDetail>(`/api/style-profiles/${id}/learn`, send('POST', { requestId: rid() })),
  editDraft: (id: string, baseVersion: number, set: Record<string, Scalar>, clear: string[]) =>
    getJson<ProfileDetail>(
      `/api/style-profiles/${id}/draft`,
      send('PUT', { requestId: rid(), baseVersion, set, clear }),
    ),
  validate: (id: string, version: number, featuresHash: string) =>
    getJson<ProfileDetail>(
      `/api/style-profiles/${id}/validate`,
      send('POST', { requestId: rid(), version, featuresHash }),
    ),
  reject: (id: string, version: number) =>
    getJson<ProfileDetail>(
      `/api/style-profiles/${id}/reject`,
      send('POST', { requestId: rid(), version }),
    ),
  games: () => getJson<{ games: string[] }>('/api/games'),
  visionEstimate: (id: string) =>
    getJson<VisionEstimate>(`/api/style-references/${id}/vision/estimate`, send('POST', {})),
  visionFrameUrl: (estimateId: string, label: string) =>
    `/api/style-vision/${estimateId}/frames/${label}`,
  /** Lance l'appel PAYANT : seulement après accord explicite (plafond et consentement). */
  visionRun: (id: string, estimateId: string, acceptMaxUsd: number) =>
    getJson<VisionRun>(
      `/api/style-references/${id}/vision`,
      send('POST', { requestId: rid(), estimateId, acceptMaxUsd, consent: true }),
    ),
  visionRuns: (id: string) =>
    getJson<{ runs: VisionRun[]; totalSpentUsd: number }>(`/api/style-references/${id}/vision`),
  projectStyle: (projectId: string) =>
    getJson<ProjectStyle>(`/api/clip-projects/${encodeURIComponent(projectId)}/style`),
  references: () => getJson<{ references: StyleReference[] }>('/api/style-references'),
  storage: () => getJson<ReferenceStorage>('/api/style-references/storage'),
  thumbnailUrl: (id: string) => `/api/style-references/${id}/thumbnail`,
  /** Téléverse une vidéo MONTÉE (copiée dans le stockage d'AI Clip Studio). */
  uploadReference: (file: File, profileId: string | null, opts: UploadOpts = {}) => {
    const q = new URLSearchParams({ name: file.name });
    if (profileId) q.set('profileId', profileId);
    return uploadFile<{ created: boolean; reference: StyleReference }>(
      `/api/style-references/upload?${q.toString()}`,
      file,
      opts,
    );
  },
  /** Associe (ou remplace) la vidéo BRUTE : fichier entier, ou extrait [startMs, endMs[. */
  attachRaw: (
    id: string,
    file: File,
    excerpt: { startMs: number; endMs: number } | null,
    opts: UploadOpts = {},
  ) => {
    const q = new URLSearchParams({ name: file.name });
    if (excerpt) {
      q.set('startMs', String(excerpt.startMs));
      q.set('endMs', String(excerpt.endMs));
    }
    return uploadFile<{ reference: StyleReference }>(
      `/api/style-references/${id}/raw?${q.toString()}`,
      file,
      { ...opts, method: 'PUT' },
    );
  },
  removeRaw: (id: string) =>
    getJson<{ reference: StyleReference }>(`/api/style-references/${id}/raw`, {
      method: 'DELETE',
    }),
  updateReference: (id: string, body: { profileId: string | null }) =>
    getJson<{ reference: StyleReference }>(`/api/style-references/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  analyze: (id: string) =>
    getJson<{ job: Job; reference: StyleReference }>(
      `/api/style-references/${id}/analyze`,
      send('POST', {}),
    ),
  remove: async (id: string) => {
    const res = await fetch(`/api/style-references/${id}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`Suppression impossible (HTTP ${res.status})`);
  },
};
