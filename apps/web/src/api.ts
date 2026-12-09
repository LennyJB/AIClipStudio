export interface HealthResponse {
  status: 'ok';
  version: string;
  uptimeSeconds: number;
  database: 'ok';
  claudeConfigured: boolean;
  /** Fenêtre native de sélection de fichiers disponible (Windows). */
  filePicker?: boolean;
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const res = await fetch('/api/health', signal ? { signal } : {});
  if (!res.ok) throw new Error(`API indisponible (HTTP ${res.status})`);
  return (await res.json()) as HealthResponse;
}

/* ------------------------------------------------------------------ */
/* Enregistrements et transcriptions (types limités à l'affichage)     */
/* ------------------------------------------------------------------ */

export interface AudioTrack {
  audioIndex: number;
  role: string;
  roleSource?: string;
  title: string | null;
  codec?: string | null;
  channels?: number | null;
  sampleRate?: number | null;
  startOffsetSec?: number;
  /** Piste « Jeu » déclarée par le créateur comme contenant des voix de joueurs. */
  transcribeVoices?: boolean;
}

export interface Recording {
  id: string;
  fileName: string;
  durationSec: number | null;
  durationSource?: string | null;
  container?: string;
  sizeBytes?: number;
  /** Disque local, ou dossier synchronisé en ligne (Google Drive, OneDrive…). */
  sourceLocation?: { kind: 'local' | 'cloud_sync'; provider: string | null };
  gameId: string;
  audioTracks: AudioTrack[];
  warnings?: string[];
  /** État du fichier (étape 8) : `degraded` si une anomalie grave est connue. */
  health?: { status: 'ok' | 'degraded'; issues: string[] };
  /** Date d'import (renvoyée par le serveur). */
  createdAt?: string;
}

export interface Transcription {
  id: string;
  audioIndex: number;
  model: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled';
  devicesUsed: ('cuda' | 'cpu')[];
  fallbackError: string | null;
  language: string | null;
  languageSource: 'detected' | 'forced' | null;
  audioDurationMs: number | null;
  checkpointMs: number;
  segmentCount: number;
  processingMs: number;
  realtimeFactor: number | null;
  error: { code: string; message: string } | null;
  createdAt: string;
}

export interface Segment {
  id: number;
  transcriptionId: string;
  audioIndex: number;
  role: string | null;
  srcStartMs: number;
  srcEndMs: number;
  text: string;
  suspicionScore: number;
  suspicionReasons: string[];
}

export interface ComparisonGroup {
  audioIndex: number;
  role: string | null;
  transcriptions: Transcription[];
  /** Faux : périphériques différents, durées non comparables. */
  sameDevices: boolean;
}

/** Aperçu du retrait d'un enregistrement (voir `GET /api/recordings/:id/removal`). */
export interface RemovalPreview {
  recordingId: string;
  fileName: string;
  willDelete: {
    transcriptions: number;
    analyses: number;
    proposals: number;
    clipProjects: number;
    renders: number;
    contentDetections: number;
    derivatives: number;
    jobs: number;
  };
  kept: string[];
  blockers: { kind: 'job' | 'render' | 'editor'; detail: string }[];
}

/** Piste et sa vérification (voir `GET /api/recordings/:id/tracks`). */
export interface TrackOverview {
  audioIndex: number;
  role: string;
  roleSource: string;
  title: string | null;
  codec: string | null;
  channels: number | null;
  sampleRate: number | null;
  confirmed: boolean;
  usedForTranscription: boolean;
  usedForEditing: boolean;
  transcription: { id: string; model: string; status: string; completedAt: string | null } | null;
  needsTranscription: boolean;
  /** Piste « Jeu » déclarée par le créateur comme contenant des voix de joueurs. */
  transcribeVoices?: boolean;
  /** Dernière mesure de parole (extraits locaux), null si jamais mesurée. */
  speech?: { ratio: number; sampledMs: number; samples: unknown[]; measuredAt: string } | null;
  /** Mesure en cours, s'il y en a une. */
  speechJob?: Job | null;
}

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled';

/** Avancement d'une piste (temps source, ms) : miroir de `@acs/shared`. */
export interface TrackProgress {
  audioIndex: number;
  transcriptionId: string;
  durationMs: number | null;
  positionMs: number;
  status: 'pending' | 'running' | 'completed';
}

/**
 * Progression détaillée d'une transcription, PERSISTÉE par le serveur : relue telle quelle après
 * un rechargement de la page (aucun calcul local). Vitesse et temps restant sont nuls tant que
 * la mesure n'est pas fiable.
 */
export interface TranscriptionProgressDetail {
  kind: 'transcription';
  stage: 'audio' | 'model' | 'transcribe' | 'done';
  currentAudioIndex: number | null;
  device: 'cuda' | 'cpu' | null;
  computeType: string | null;
  fallbackReason: string | null;
  fallbackHint: { summary: string; fix: string | null } | null;
  tracks: TrackProgress[];
  processedAudioMs: number;
  transcribeElapsedMs: number;
  realtimeFactor: number | null;
  etaMs: number | null;
  updatedAt: string;
}

export interface Job {
  id: string;
  type?: string;
  recordingId?: string | null;
  status: JobStatus;
  progress: number;
  error: { code: string; message: string } | null;
  progressDetail?: TranscriptionProgressDetail | null;
  createdAt?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

/** Ligne du centre des traitements. */
export interface JobListItem extends Job {
  type: string;
  recordingId: string | null;
  fileName: string | null;
  retryable: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TranscriptionConfig {
  defaultModel: string;
  modelChoices: string[];
  device: string;
  language: string;
}

/** Erreur renvoyée par l'API : code stable et détails éventuels (conflits de la revue…). */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly details: unknown,
  ) {
    super(message);
  }
}

export async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = (await res.json().catch(() => null)) as
    (T & { error?: { message?: string; code?: string; details?: unknown } }) | null;
  if (!res.ok) {
    throw new ApiError(
      body?.error?.message ?? `Erreur HTTP ${res.status}`,
      res.status,
      body?.error?.code ?? null,
      body?.error?.details,
    );
  }
  return body as T;
}

export const api = {
  recordings: () => getJson<{ recordings: Recording[] }>('/api/recordings'),
  /** Importe un fichier local (référencé, jamais copié ni modifié) par son chemin absolu. */
  /** Confirme (ou corrige) explicitement le rôle de chaque piste : provenance `override`. */
  confirmTrackRoles: (recordingId: string, roles: string[]) =>
    getJson<{ recording: Recording }>(`/api/recordings/${recordingId}/tracks`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roles }),
    }),
  /**
   * Importe un fichier local DÉSIGNÉ PAR LE SERVEUR (fenêtre de sélection native) : il est
   * référencé, jamais copié ni modifié. Aucun chemin n'est saisi par l'utilisateur.
   */
  importRecording: (body: { path: string; gameId?: string }) =>
    getJson<{ recording: Recording; created: boolean }>('/api/recordings', send('POST', body)),
  /** Ce que le retrait effacera, ce qu'il conserve et ce qui l'empêche (ne modifie rien). */
  removalPreview: (recordingId: string) =>
    getJson<RemovalPreview>(`/api/recordings/${recordingId}/removal`),
  /** Retrait confirmé par le nom exact du fichier (original et exports conservés). */
  removeRecording: (recordingId: string, confirmFileName: string) =>
    getJson<RemovalPreview & { removedAt: string }>(
      `/api/recordings/${recordingId}/removal`,
      send('POST', { confirmFileName }),
    ),
  /** Pistes : rôle, provenance, usage et transcriptions existantes. */
  tracks: (recordingId: string) =>
    getJson<{ tracks: TrackOverview[]; toTranscribe: number[]; unconfirmed: number[] }>(
      `/api/recordings/${recordingId}/tracks`,
    ),
  /** Mesure de parole d'une piste (aide à la décision, jamais une décision). */
  measureSpeech: (recordingId: string, audioIndex: number) =>
    getJson<{ job: Job }>(
      `/api/recordings/${recordingId}/tracks/${audioIndex}/speech`,
      send('POST', {}),
    ),
  /** Déclare (ou retire) des voix de joueurs à transcrire sur une piste « Jeu ». */
  setTrackVoices: (recordingId: string, audioIndex: number, transcribeVoices: boolean) =>
    getJson<{ recording: Recording }>(
      `/api/recordings/${recordingId}/tracks/${audioIndex}/voices`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ transcribeVoices }),
      },
    ),
  /** Prépare l'extrait d'écoute (30 s) d'une piste à partir de `startMs`. */
  prepareTrackPreview: (recordingId: string, audioIndex: number, startMs: number) =>
    getJson<{ status: 'ready' | 'pending'; job?: Job | null; startMs: number; endMs: number }>(
      `/api/recordings/${recordingId}/tracks/${audioIndex}/preview`,
      send('POST', { startMs }),
    ),
  trackPreviewUrl: (recordingId: string, audioIndex: number, startMs: number) =>
    `/api/recordings/${recordingId}/tracks/${audioIndex}/preview?startMs=${startMs}`,
  /** Ouvre l'explorateur de Windows (sélection multiple) ; rien n'est importé à ce stade. */
  pickFiles: () =>
    getJson<{
      cancelled: boolean;
      files: { path: string; fileName: string }[];
      rejected: { fileName: string; reason: string }[];
    }>('/api/recordings/pick-files', send('POST', {})),
  transcriptionConfig: () => getJson<TranscriptionConfig>('/api/transcription/config'),
  transcriptions: (recordingId: string) =>
    getJson<{ transcriptions: Transcription[]; comparisons: ComparisonGroup[] }>(
      `/api/recordings/${recordingId}/transcriptions`,
    ),
  transcript: (recordingId: string, q: { model?: string; transcriptionIds?: string[] }) => {
    const params = new URLSearchParams();
    if (q.transcriptionIds?.length) params.set('transcriptionIds', q.transcriptionIds.join(','));
    else if (q.model) params.set('model', q.model);
    return getJson<{ transcriptions: Transcription[]; segments: Segment[] }>(
      `/api/recordings/${recordingId}/transcript?${params.toString()}`,
    );
  },
  /**
   * Lance (ou reprend) la transcription. `audioIndexes` : seulement ces pistes ; `force` :
   * retranscrire même si une transcription identique existe.
   */
  startTranscription: (
    recordingId: string,
    model: string,
    opts: { audioIndexes?: number[]; force?: boolean } = {},
  ) =>
    getJson<{ status: 'ready' | 'pending'; job: Job | null }>(
      `/api/recordings/${recordingId}/transcriptions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, ...opts }),
      },
    ),
  job: (jobId: string) => getJson<{ job: Job }>(`/api/jobs/${jobId}`),
  /** Traitements d'un enregistrement (les plus récents d'abord) : reprise du suivi au chargement. */
  recordingJobs: (recordingId: string) =>
    getJson<{ jobs: Job[] }>(`/api/recordings/${recordingId}`).then((r) => r.jobs),
  /** Centre des traitements : actifs d'abord, puis les plus récents. */
  jobs: (q: { status?: JobStatus[]; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (q.status?.length) params.set('status', q.status.join(','));
    if (q.limit) params.set('limit', String(q.limit));
    const qs = params.toString();
    return getJson<{ jobs: JobListItem[]; running: Record<string, string | null> }>(
      `/api/jobs${qs ? `?${qs}` : ''}`,
    );
  },
  cancelJob: (jobId: string) =>
    getJson<{ job: Job }>(`/api/jobs/${jobId}/cancel`, { method: 'POST' }),
  retryJob: (jobId: string) =>
    getJson<{ job: Job; created: boolean }>(`/api/jobs/${jobId}/retry`, { method: 'POST' }),
};

/* ------------------------------------------------------------------ */
/* Analyse éditoriale — étape 4a : préparation locale, aucun appel API */
/* ------------------------------------------------------------------ */

export type FramingStatus = 'none' | 'not_validated' | 'changed' | 'missing' | 'validated';

export interface AnalysisSettings {
  discordTextAllowed: boolean;
  discordConsentNote: string | null;
  discordConsentAt: string | null;
  /** Accord DISTINCT pour le texte des joueurs en jeu (piste « Jeu » déclarée porteuse de voix). */
  gameVoicesTextAllowed?: boolean;
  gameVoicesConsentNote?: string | null;
  facecamAllowed: boolean;
  framingProfileId: string | null;
  framingValidatedAt: string | null;
  framingStatus: FramingStatus;
}

export interface FramingProfile {
  id: string;
  displayName: string;
  description?: string;
  facecam: unknown;
  masks: { label: string }[];
}

export interface FramingPreview {
  atMs: number;
  files: {
    kind: 'annotated' | 'gameplay' | 'facecam';
    name: string;
    url: string;
    width: number;
    height: number;
  }[];
}

export interface AnalysisSignal {
  kind: string;
  source: string;
  startMs: number;
  endMs: number;
  speaker?: string;
  value: number;
}

export interface AnalysisWindow {
  id: string;
  rank: number;
  coreStartMs: number;
  coreEndMs: number;
  startMs: number;
  endMs: number;
  localScore: number;
  signals: AnalysisSignal[];
  frames: { label: string; derivativeId: string; atMs: number; region: string }[];
  estimate: {
    textTokens: number;
    imageTokens: number;
    typicalUsd?: number;
    maxUsd?: number;
  } | null;
}

export interface AnalysisEstimate {
  pricingVersion: string;
  models: { triage: string; deep: string };
  effort: string;
  budgetUsd: number;
  assumptions: string[];
  triage: { typicalUsd: number; maxUsd: number; chunks: unknown[] };
  totals: { typicalUsd: number; maxUsd: number };
  fit: { windowCount: number; typicalWindows: number; worstCaseWindows: number };
}

/** Accord de budget supplémentaire (historique immuable). */
export interface BudgetGrant {
  id: string;
  amountUsd: number;
  budgetBeforeUsd: number;
  budgetAfterUsd: number;
  /** Coût déjà compté au moment de l'accord (jamais remis à zéro). */
  spentAtGrantUsd: number;
  createdAt: string;
}

/** Avancement d'une analyse avec Claude, calculé par le serveur sur les données persistées. */
export interface AnalysisProgress {
  phase: 'todo' | 'running' | 'awaiting_review' | 'partial' | 'done' | 'stopped' | 'error';
  stopReason:
    'budget' | 'overrun' | 'interrupted' | 'cancelled' | 'failed_windows' | 'error' | null;
  stopMessage: string | null;
  /** `total` est null tant que les fenêtres n'ont pas été construites. */
  candidates: { total: number | null; fromSignals: number; fromTriage: number; fromBoth: number };
  triage: { chunksRead: number; chunksFailed: number; momentsFlagged: number; costUsd: number };
  deep: {
    analyzed: number;
    refused: number;
    truncated: number;
    failed: number;
    remaining: number;
    costUsd: number;
    avgCostUsd: number | null;
  };
  proposals: { total: number; clips: number; secondary: number };
  budget: {
    initialUsd: number;
    authorizedUsd: number;
    spentUsd: number;
    reservedUsd: number;
    overrunUsd: number;
    totalCostUsd: number;
    remainingUsd: number;
    maxTotalUsd: number;
    maxExtraUsd: number;
    grants: BudgetGrant[];
  };
  continuable: boolean;
  /** Réglages, profils ou transcriptions modifiés depuis la demande (route de détail). */
  inputsChanged?: boolean;
}

export interface AnalysisRun {
  id: string;
  status: string;
  mode: string;
  progress?: AnalysisProgress | null;
  windowCount: number;
  budgetUsd: number;
  spentUsd: number;
  estimate: AnalysisEstimate | null;
  error: { code: string; message: string } | null;
  createdAt: string;
}

export interface AnalysisManifest {
  nothingSent: boolean;
  tracks: { audioIndex: number; role: string; textTransmitted: boolean; reason: string }[];
  privacy: { imagesSent: boolean; noImagesReason: string | null; pseudonymLabelsUsed: string[] };
  triage: { scope: string; chunks: { index: number; startMs: number; endMs: number }[] };
}

export const send = (method: 'POST' | 'PUT' | 'DELETE', body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export const analysisApi = {
  settings: (recordingId: string) =>
    getJson<{ settings: AnalysisSettings }>(`/api/recordings/${recordingId}/analysis-settings`),
  updateSettings: (recordingId: string, patch: Record<string, unknown>) =>
    getJson<{ settings: AnalysisSettings }>(
      `/api/recordings/${recordingId}/analysis-settings`,
      send('PUT', patch),
    ),
  framingProfiles: () => getJson<{ profiles: FramingProfile[] }>('/api/framing-profiles'),
  preview: (recordingId: string, profileId: string, atMs?: number) =>
    getJson<FramingPreview>(
      `/api/recordings/${recordingId}/framing-preview`,
      send('POST', atMs === undefined ? { profileId } : { profileId, atMs }),
    ),
  validateFraming: (recordingId: string, profileId: string) =>
    getJson<{ settings: AnalysisSettings }>(
      `/api/recordings/${recordingId}/framing-validation`,
      send('POST', { profileId }),
    ),
  prepare: (recordingId: string, force = false) =>
    getJson<{ status: 'ready' | 'pending'; run: AnalysisRun; job: Job | null }>(
      `/api/recordings/${recordingId}/analyses`,
      send('POST', { dryRun: true, force }),
    ),
  runs: (recordingId: string) =>
    getJson<{ runs: AnalysisRun[] }>(`/api/recordings/${recordingId}/analyses`),
  run: (runId: string) =>
    getJson<{ run: AnalysisRun; windows: AnalysisWindow[] }>(`/api/analyses/${runId}`),
  manifest: (runId: string) =>
    getJson<{ manifest: AnalysisManifest }>(`/api/analyses/${runId}/manifest`),
  windowPayload: (runId: string, rank: number) =>
    getJson<{ text: string }>(`/api/analyses/${runId}/windows/${rank}/payload`),
  triageChunk: (runId: string, index: number) =>
    getJson<{ text: string }>(`/api/analyses/${runId}/triage/${index}`),
};

/* ------------------------------------------------------------------ */
/* Analyse avec Claude (étape 4b) : payante, plafond de réservation    */
/* ------------------------------------------------------------------ */

export interface AnalysisPublicConfig {
  mode: string;
  claudeConfigured: boolean;
  models: { triage: string; deep: string };
  effort: string;
  budgetUsd: number;
  minRelevance: number;
  minReliability: number;
}

export interface ClaudeRun {
  id: string;
  status: string;
  stage: string | null;
  /** Plafond de réservation (garanti avant chaque envoi). */
  budgetUsd: number;
  spentUsd: number;
  reservedUsd: number;
  /** Coût réel calculé au-delà du plafond (0 normalement). */
  overrunUsd: number;
  /** Coût réel calculé total ; peut dépasser `budgetUsd` si `overrunUsd` > 0. */
  totalCostUsd: number;
  windowCount: number;
  error: { code: string; message: string } | null;
  createdAt: string;
  mode: string;
  progress?: AnalysisProgress | null;
  /** Pause de relecture : `review` est renseigné à la pause, `reviewApprovedAt` à l'accord. */
  config?: {
    review?: { deepRequests: number; deepMaxUsd: number; remainingUsd: number };
    reviewApprovedAt?: string;
  };
}

export interface RunRequest {
  name: string;
  stage: 'triage' | 'deep';
  requestHash: string | null;
  sentToClaude: boolean;
}

/** Pause de relecture : requêtes Opus écrites, rien n'est envoyé avant l'accord. */
export const isAwaitingReview = (run: ClaudeRun) =>
  run.status === 'pending' && run.stage === 'awaiting_review' && !run.config?.reviewApprovedAt;

export interface Proposal {
  id: string;
  tier: 'clip' | 'secondary';
  title: string;
  explanation: string;
  categories: string[];
  relevance: number;
  reliability: number;
  reliabilityDetail: { reasons?: string[] };
  flags: string[];
  srcStartMs: number;
  srcEndMs: number;
  uncertainty: string | null;
  evidence: { kind: string; segmentId: number | null; quote: string | null; verified: boolean }[];
}

export interface CallsSummary {
  calls: {
    id: string;
    stage: string;
    status: string;
    costUsd: number;
    windowId: string | null;
    refusalCategory: string | null;
  }[];
  costs: {
    realCostUsd: number;
    budgetUsd: number;
    overrunUsd: number;
    budgetExceeded: boolean;
    aboveReservationCalls: number;
    aboveReservationUsd: number;
    calls: number;
    reusedCalls: number;
    unknownCostCalls: number;
  };
}

export const claudeApi = {
  config: () => getJson<AnalysisPublicConfig>('/api/analysis/config'),
  start: (recordingId: string, acceptBudgetUsd: number) =>
    getJson<{ status: 'ready' | 'pending'; run: ClaudeRun; job: Job | null }>(
      `/api/recordings/${recordingId}/analyses`,
      send('POST', { mode: 'claude', acceptBudgetUsd }),
    ),
  runs: (recordingId: string) =>
    getJson<{ runs: ClaudeRun[] }>(`/api/recordings/${recordingId}/analyses`),
  run: (runId: string) =>
    getJson<{
      run: ClaudeRun;
      windows: { id: string; status: string; origin: string; costUsd: number }[];
    }>(`/api/analyses/${runId}`),
  proposals: (runId: string) =>
    getJson<{ proposals: Proposal[] }>(`/api/analyses/${runId}/proposals`),
  calls: (runId: string) => getJson<CallsSummary>(`/api/analyses/${runId}/calls`),
  requests: (runId: string) =>
    getJson<{ requests: RunRequest[] }>(`/api/analyses/${runId}/requests`),
  approveReview: (runId: string, acceptBudgetUsd: number) =>
    getJson<{ status: 'pending'; run: ClaudeRun; job: Job | null }>(
      `/api/analyses/${runId}/approve-review`,
      send('POST', { acceptBudgetUsd }),
    ),
  progress: (runId: string) =>
    getJson<{ progress: AnalysisProgress }>(`/api/analyses/${runId}/progress`),
  /** Reprise de la MÊME analyse : le nouveau plafond total doit être confirmé (acceptBudgetUsd). */
  continue: (runId: string, extraBudgetUsd: number, acceptBudgetUsd: number) =>
    getJson<{ status: 'pending'; run: ClaudeRun; job: Job | null }>(
      `/api/analyses/${runId}/continue`,
      send('POST', { extraBudgetUsd, acceptBudgetUsd }),
    ),
};

/* -------------------------------------------------------------------------- */
/* Revue des propositions (étape 5)                                            */
/* -------------------------------------------------------------------------- */

/** Motifs de refus (identiques à @acs/memory, vérifié par un test). */
export const REJECT_REASONS = [
  'pas_drole',
  'manque_de_contexte',
  'chute_coupee',
  'trop_long',
  'trop_court',
  'deja_vu',
  'gameplay_sans_interet',
  'audio_inaudible',
  'contenu_a_eviter',
  'autre',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export const REJECT_REASON_LABELS: Record<RejectReason, string> = {
  pas_drole: 'Pas drôle',
  manque_de_contexte: 'Manque de contexte',
  chute_coupee: 'Chute coupée',
  trop_long: 'Trop long',
  trop_court: 'Trop court',
  deja_vu: 'Déjà vu',
  gameplay_sans_interet: 'Gameplay sans intérêt',
  audio_inaudible: 'Audio inaudible',
  contenu_a_eviter: 'Contenu à éviter',
  autre: 'Autre',
};

export type ReviewStatus = 'pending' | 'accepted' | 'rejected';
export type ReviewState = 'to_review' | 'accepted' | 'rejected' | 'already_reviewed' | 'merged';

export interface ReviewDecision {
  status: ReviewStatus;
  reasons: RejectReason[];
  comment: string | null;
  decidedAt?: string | null;
  version?: number;
}

export interface EffectiveDecision {
  status: ReviewStatus;
  reasons: RejectReason[];
  comment: string | null;
  sourceProposalId: string | null;
  eventId: string | null;
  inherited: boolean;
  source: { proposalId: string; runId: string; title: string; decidedAt: string | null } | null;
}

export interface ReviewProposal extends Proposal {
  runId: string;
  recordingId: string;
  punchlineMs: number;
  mergedIntoId: string | null;
  explanation: string;
  editingHint: { mode?: string; ideas?: string[] } | null;
}

export interface ReviewItem {
  proposal: ReviewProposal;
  momentId: string | null;
  review: ReviewDecision | null;
  supersededReview: ReviewDecision | null;
  effective: EffectiveDecision;
  state: ReviewState;
  version: number;
}

export interface ReviewList {
  run: { id: string; status: string; createdAt: string } | null;
  runs: { id: string; status: string; createdAt: string }[];
  items: ReviewItem[];
  counts: Record<ReviewState | 'all', number>;
  /** Mêmes compteurs, par onglet. Absent des anciennes réponses. */
  countsByTier?: Record<'clip' | 'secondary', Record<ReviewState | 'all', number>>;
}

export interface ReviewDetail extends ReviewItem {
  moment: {
    id: string;
    members: { proposalId: string; runId: string; title: string; isSource: boolean }[];
  } | null;
  run: {
    id: string;
    createdAt: string;
    promptVersion: string | null;
    models: { triage: string | null; deep: string | null };
  } | null;
}

export interface ContextSegment {
  id: number;
  role: string | null;
  srcStartMs: number;
  srcEndMs: number;
  text: string;
  inClip: boolean;
  marker: 'setup' | 'punchline' | 'reaction_end' | null;
  sentToClaude: boolean;
}

export interface FeedbackEventView {
  seq: number;
  id: string;
  type: 'proposal_accepted' | 'proposal_rejected' | 'proposal_reset';
  occurredAt: string;
  proposalId: string;
  runId: string;
  newStatus: ReviewStatus;
  reasons: RejectReason[];
  comment: string | null;
  reevaluatesEventId: string | null;
  current: boolean;
}

export interface DecisionRequest {
  requestId: string;
  decision: ReviewStatus;
  reasons?: RejectReason[];
  comment?: string;
  expectedVersion?: number;
  reevaluate?: boolean;
}

interface AudioPreparationCommon {
  /** Piste réellement écoutée. */
  audioIndex: number;
  /** Pistes de l'enregistrement, pour en choisir une autre. */
  tracks: { audioIndex: number; role: string; title: string | null }[];
  windowStartMs: number;
  windowEndMs: number;
}

export type AudioPreparation =
  | ({ status: 'ready'; derivativeId: string; durationMs: number | null } & AudioPreparationCommon)
  | ({ status: 'pending'; job: Job | null } & AudioPreparationCommon);

export const reviewApi = {
  list: (
    recordingId: string,
    q: { runId?: string; tier?: 'clip' | 'secondary'; status?: string } = {},
  ) => {
    const params = new URLSearchParams();
    if (q.runId) params.set('runId', q.runId);
    if (q.tier) params.set('tier', q.tier);
    if (q.status) params.set('status', q.status);
    const qs = params.toString();
    return getJson<ReviewList>(`/api/recordings/${recordingId}/proposals${qs ? `?${qs}` : ''}`);
  },
  detail: (id: string) => getJson<ReviewDetail>(`/api/proposals/${id}`),
  context: (id: string) =>
    getJson<{ segments: ContextSegment[]; clip: { srcStartMs: number; srcEndMs: number } }>(
      `/api/proposals/${id}/context`,
    ),
  history: (id: string) => getJson<{ events: FeedbackEventView[] }>(`/api/proposals/${id}/events`),
  decide: (id: string, body: DecisionRequest) =>
    getJson<ReviewItem & { outcome: 'applied' | 'noop'; replayed: boolean }>(
      `/api/proposals/${id}/decision`,
      send('POST', body),
    ),
  detach: (id: string, body: { requestId: string; comment?: string }) =>
    getJson<{ outcome: string }>(`/api/proposals/${id}/detach`, send('POST', body)),
  /** Extrait d'écoute : piste choisie, sinon « Tout », sinon le micro (choix du serveur). */
  prepareAudio: (id: string, audioIndex?: number) =>
    getJson<AudioPreparation>(
      `/api/proposals/${id}/audio`,
      send('POST', audioIndex === undefined ? {} : { audioIndex }),
    ),
  audioUrl: (id: string, derivativeId: string, audioIndex: number) =>
    `/api/proposals/${id}/audio?v=${encodeURIComponent(derivativeId)}&audioIndex=${audioIndex}`,
};

/* ------------------------------------------------------------------ */
/* Étape 6 : projets de clip, audio exporté et rendus                  */
/* ------------------------------------------------------------------ */

export type VoiceCategory = 'discord_voices' | 'game_voice_chat' | 'other_voices';
export type DeclarationSubject = 'mix_composition' | 'game_composition' | 'mic_composition';
export type Presence = 'present' | 'absent';
export type CaptionRole = 'mic' | 'discord' | 'mix';
export type LayoutPreset = 'facecam_top' | 'gameplay_crop' | 'blurred_fit';

export type MissingRequirement =
  | { kind: 'declaration'; subject: DeclarationSubject }
  | { kind: 'consent'; subject: VoiceCategory }
  | { kind: 'confirmation'; subject: 'track_roles' };

export interface TrackRef {
  audioIndex: number;
  role: string;
}

/** Décision du SERVEUR (allowedAudio) : l'interface l'affiche, elle ne la recalcule jamais. */
export interface AudioDecision {
  tracks: (TrackRef & { exportable: boolean; missing: MissingRequirement[]; reason: string })[];
  mode: 'individual' | 'mix' | 'none';
  selected: TrackRef[];
  captionRoles: CaptionRole[];
  missing: MissingRequirement[];
}

export interface ExportAudioEvent {
  id: string;
  kind: 'consent' | 'declaration';
  subject: string;
  action: 'granted' | 'revoked' | 'declared';
  payload: Record<string, Presence> | null;
  note: string | null;
  source: string;
  createdAt: string;
}

export interface ExportAudioView {
  recordingId: string;
  state: {
    consents: Record<VoiceCategory, boolean>;
    mixComposition: Record<string, Presence> | null;
    gameComposition: Record<string, Presence> | null;
    micComposition: Record<string, Presence> | null;
  };
  decision: AudioDecision;
  history: ExportAudioEvent[];
}

export type ExportAudioBody =
  | {
      requestId: string;
      kind: 'consent';
      subject: VoiceCategory;
      action: 'granted' | 'revoked';
      note?: string;
    }
  | {
      requestId: string;
      kind: 'declaration';
      subject: DeclarationSubject;
      payload: Record<string, Presence>;
      note?: string;
    };

export interface RenderSummary {
  id: string;
  kind: 'preview' | 'final';
  status: RenderStatus;
}

export interface ClipListItem {
  proposal: { id: string; title: string; tier: string; srcStartMs: number; srcEndMs: number };
  momentId: string | null;
  inherited: boolean;
  /** Vrai : la décision effective n'est plus « acceptée » ; aucune modification possible. */
  readOnly: boolean;
  decision: 'pending' | 'accepted' | 'rejected';
  project: { id: string; currentRevision: number; lastRender: RenderSummary | null } | null;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CaptionStyle {
  font: 'Montserrat ExtraBold' | 'Inter';
  sizePx: number;
  color: string;
  highlightColor: string;
  outlineColor: string;
  outlinePx: number;
  shadow: boolean;
  position: 'top' | 'middle' | 'bottom_safe';
  uppercase: boolean;
  maxCharsPerLine: number;
  maxLines: 1 | 2;
  karaoke: boolean;
  emphasizePunchline: boolean;
}

export interface ClipEffect {
  id: string;
  type: 'caption_emphasis' | 'punch_zoom' | 'reaction_hold';
  params: Record<string, number>;
  timing: { anchor: 'source'; srcStartMs: number; srcEndMs: number };
  enabled: boolean;
  origin: 'auto' | 'creator';
  reason: string;
  signals: Record<string, number>;
}

export interface ClipDocument {
  origin: { proposalId: string; proposalBounds: { srcStartMs: number; srcEndMs: number } };
  segments: { kind: string; srcStartMs: number; srcEndMs: number }[];
  layout: {
    preset: LayoutPreset;
    facecamRect: Rect | null;
    focusX: number;
    facecamShare: number;
    masks: { rect: Rect; label: string; mode: 'opaque' | 'off' }[];
  };
  captions: {
    enabled: boolean;
    sources: CaptionRole[];
    style: CaptionStyle;
    corrections: { itemId: string; originalText: string; correctedText: string }[];
  };
  effects: ClipEffect[];
  audio: {
    tracks: (TrackRef & { gainDb: number; enabled: boolean })[];
    silent: boolean;
    loudnorm: { enabled: boolean; targetLufs: -14 };
  };
  mode: 'fidele' | 'enrichi';
  durationPolicy: { minMs: number; maxMs: number; outOfRangeConfirmedForRevision: number | null };
}

export interface DisplayCaption {
  itemId: string;
  speakerRole: CaptionRole;
  originalText: string;
  text: string;
  corrected: boolean;
  replacements: number;
  editRanges: { editStartMs: number; editEndMs: number }[];
}

export interface ProjectView {
  project: { id: string; proposalId: string; recordingId: string; currentRevision: number };
  revision: number;
  documentHash: string;
  document: ClipDocument;
  decision: { status: 'pending' | 'accepted' | 'rejected'; inherited: boolean; merged: boolean };
  editable: boolean;
  warnings: { code: string; message: string }[];
  durationMs: number;
  durationAccepted: boolean;
  audio: AudioDecision;
  captions: DisplayCaption[] | null;
  captionsError: string | null;
}

/** Réglages acceptés par PATCH (sous-ensemble du schéma serveur, validé côté serveur). */
export interface ProjectChanges {
  layout?: { preset?: LayoutPreset; focusX?: number; facecamShare?: number };
  masks?: { modes: { index: number; mode: 'opaque' | 'off' }[]; acknowledgeMaskRisk?: boolean };
  captions?: { enabled?: boolean; sources?: CaptionRole[]; style?: Partial<CaptionStyle> };
  corrections?: { itemId: string; text: string | null }[];
  audio?: {
    tracks?: { audioIndex: number; enabled?: boolean; gainDb?: number }[];
    silent?: boolean;
    loudnorm?: boolean;
  };
  effects?: { id: string; enabled: boolean }[];
  bounds?: { startMs?: number; endMs?: number };
  confirmDuration?: boolean;
  mode?: 'fidele' | 'enrichi';
}

export type RenderStatus =
  'queued' | 'running' | 'finalizing' | 'succeeded' | 'failed' | 'cancelled' | 'evicted';

export interface RenderRow {
  id: string;
  projectId: string;
  revision: number;
  kind: 'preview' | 'final';
  status: RenderStatus;
  srtRelPath: string | null;
  outputRelPath: string | null;
  sizeBytes: number | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  warnings: { code: string; message: string }[];
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface RenderView {
  render: RenderRow;
  progress: number;
  decisionChangedSinceExport: boolean;
}

const patch = (body: unknown): RequestInit => ({
  method: 'PATCH',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export const clipsApi = {
  list: (recordingId: string) =>
    getJson<{ items: ClipListItem[] }>(`/api/recordings/${recordingId}/clips`),
  exportAudio: (recordingId: string) =>
    getJson<ExportAudioView>(`/api/recordings/${recordingId}/export-audio`),
  recordExportAudio: (recordingId: string, body: ExportAudioBody) =>
    getJson<ExportAudioView>(`/api/recordings/${recordingId}/export-audio`, send('POST', body)),
  create: (proposalId: string, requestId: string) =>
    getJson<ProjectView & { created: boolean }>(
      `/api/proposals/${proposalId}/clip-project`,
      send('POST', { requestId }),
    ),
  view: (projectId: string) => getJson<ProjectView>(`/api/clip-projects/${projectId}`),
  patch: (
    projectId: string,
    body: { requestId: string; baseRevision: number; changes: ProjectChanges },
  ) => getJson<ProjectView & { replayed: boolean }>(`/api/clip-projects/${projectId}`, patch(body)),
  suggestEffects: (projectId: string, body: { requestId: string; baseRevision: number }) =>
    getJson<{ revision: number; replayed: boolean; suggested: ClipEffect[] }>(
      `/api/clip-projects/${projectId}/effects/suggest`,
      send('POST', body),
    ),
  frameUrl: (projectId: string, atEditMs = 0) =>
    `/api/clip-projects/${projectId}/frame?atEditMs=${Math.max(0, Math.round(atEditMs))}`,
  renders: (projectId: string) =>
    getJson<{ renders: RenderRow[] }>(`/api/clip-projects/${projectId}/renders`),
  requestRender: (projectId: string, body: { requestId: string; kind: 'preview' | 'final' }) =>
    getJson<{ render: RenderRow; created: boolean }>(
      `/api/clip-projects/${projectId}/renders`,
      send('POST', body),
    ),
  render: (renderId: string) => getJson<RenderView>(`/api/renders/${renderId}`),
  cancelRender: (renderId: string) =>
    getJson<unknown>(`/api/renders/${renderId}/cancel`, send('POST', {})),
  videoUrl: (renderId: string) => `/api/renders/${renderId}/video`,
  downloadUrl: (renderId: string) => `/api/renders/${renderId}/download`,
  srtUrl: (renderId: string) => `/api/renders/${renderId}/subtitles.srt`,
};

/** Image fixe : réponse binaire ; erreurs JSON converties en ApiError. */
export async function fetchFrame(url: string, signal: AbortSignal): Promise<Blob> {
  const res = await fetch(url, { signal });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: { message?: string; code?: string };
    } | null;
    throw new ApiError(
      body?.error?.message ?? `Erreur HTTP ${res.status}`,
      res.status,
      body?.error?.code ?? null,
      null,
    );
  }
  return await res.blob();
}

/* ------------------------------------------------------------------ */
/* Étape 9 : types de contenu et segmentation temporelle               */
/* ------------------------------------------------------------------ */

export type SegmentContentType =
  'gaming' | 'just_chatting' | 'reaction' | 'podcast' | 'irl' | 'unknown';

export interface ContentSegment {
  startMs: number;
  endMs: number;
  type: SegmentContentType;
  confidence: number;
  source: 'auto' | 'manual';
}

export interface DetectedContentSegment extends ContentSegment {
  basis: ('transcription' | 'structure_audio' | 'visuel' | 'image')[];
  candidates: { type: Exclude<SegmentContentType, 'unknown'>; score: number }[];
  reason?: string;
}

export interface ContentSummary {
  kind: Exclude<SegmentContentType, 'unknown'> | 'mixed' | 'unknown';
  types: { type: Exclude<SegmentContentType, 'unknown'>; durationMs: number; share: number }[];
  unknownShare: number;
}

export interface ContentTypesView {
  recordingId: string;
  durationMs: number | null;
  detection: {
    id: number;
    createdAt: string;
    stale: boolean | null;
    detection: {
      durationMs: number;
      segments: DetectedContentSegment[];
      summary: ContentSummary;
      limits: string[];
    };
  } | null;
  correction: { id: number; createdAt: string; segments: ContentSegment[] | null } | null;
  effective: {
    source: 'manual' | 'auto';
    segments: ContentSegment[];
    summary: ContentSummary;
  } | null;
  /** Ce que l'analyse éditoriale fera de la segmentation (même règle que le serveur). */
  analysis: 'none' | 'stale_detection' | 'not_relevant' | 'used' | null;
  job: Job | null;
}

export const contentApi = {
  view: (recordingId: string) =>
    getJson<ContentTypesView>(`/api/recordings/${recordingId}/content-types`),
  detect: (recordingId: string, force = false) =>
    getJson<{ status: 'ready' | 'pending'; job: Job | null; view: ContentTypesView }>(
      `/api/recordings/${recordingId}/content-types/detect`,
      send('POST', { force }),
    ),
  /** `segments: null` : revenir à la détection automatique. */
  correct: (
    recordingId: string,
    requestId: string,
    segments: { startMs: number; endMs: number; type: SegmentContentType }[] | null,
  ) =>
    getJson<ContentTypesView>(
      `/api/recordings/${recordingId}/content-types`,
      send('PUT', { requestId, segments }),
    ),
};

/** Modèle de reconnaissance d'image locale (CLIP), facultatif. */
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
  job: Job | null;
  lastError: string | null;
}

export const visionApi = {
  status: () => getJson<VisionModelStatus>('/api/vision-model'),
  /** Le créateur accepte la taille EXACTE annoncée : sinon le serveur refuse. */
  install: (acceptDownloadBytes: number) =>
    getJson<VisionModelStatus>('/api/vision-model/install', send('POST', { acceptDownloadBytes })),
  remove: () => getJson<VisionModelStatus>('/api/vision-model', send('DELETE', {})),
};
