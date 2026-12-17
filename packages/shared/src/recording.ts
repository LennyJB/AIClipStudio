import { z } from 'zod';

/**
 * Rôle d'une piste audio d'un enregistrement OBS.
 *  - mic     : micro du créateur seul
 *  - discord : conversations Discord seules
 *  - game    : son du jeu / navigateur, y compris les voix des joueurs EN JEU si elles passent
 *              par le jeu (jamais le micro du créateur ni Discord)
 *  - mix     : piste globale (« Tout ») dont la composition n'est PAS connue : jamais considérée
 *              comme micro, jeu ou Discord, jamais séparée
 *  - unknown : rôle non établi, à confirmer par le créateur
 */
export const TrackRoleSchema = z.enum(['mic', 'discord', 'game', 'mix', 'unknown']);
export type TrackRole = z.infer<typeof TrackRoleSchema>;

export type TrackRoleSource = 'override' | 'title' | 'config' | 'single_track' | 'default';

/**
 * Conteneurs acceptés : MKV et MP4 (OBS, rediffusions Twitch téléchargées), MOV/M4V, et MPEG-TS
 * (`.ts`, flux Twitch enregistré tel quel). Le CONTENU est revérifié par ffprobe.
 */
export const SUPPORTED_EXTENSIONS = ['.mkv', '.mp4', '.mov', '.m4v', '.ts'] as const;

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled';
export type JobType =
  | 'extract_transcription_audio'
  | 'extract_audio_stems'
  | 'compute_waveform'
  | 'transcribe_recording'
  | 'prepare_analysis'
  | 'run_analysis'
  | 'render_clip'
  | 'video_proxy'
  | 'thumbnail_sprite'
  | 'detect_content_types'
  | 'analyze_style_reference'
  | 'export_raw_clip'
  | 'measure_track_speech'
  | 'install_vision_model'
  | 'import_video_asset'
  | 'vision_style_reference';

/**
 * File d'exécution :
 *  - `heavy`       : long, en arrière-plan (extraction complète, transcription sur GPU) ;
 *  - `interactive` : préparation de clip (pistes de montage, formes d'onde) ;
 *  - `analysis`    : analyse éditoriale (préparation locale légère, puis appels réseau à
 *                    l'étape 4b), indépendante du GPU.
 */
export type JobLane = 'heavy' | 'interactive' | 'analysis';

/** Étape d'une transcription en cours. */
export type TranscriptionStage = 'audio' | 'model' | 'transcribe' | 'done';

/** Avancement d'une piste dans un traitement de transcription (temps SOURCE, ms). */
export interface TrackProgress {
  audioIndex: number;
  transcriptionId: string;
  /** Durée de la piste ; null tant que l'audio d'entrée n'est pas prêt. */
  durationMs: number | null;
  /** Position atteinte (ms source), toujours ≤ durationMs. */
  positionMs: number;
  status: 'pending' | 'running' | 'completed';
}

/**
 * Progression DÉTAILLÉE d'une transcription, persistée avec le traitement (`jobs`) et relue par
 * l'interface après un rechargement. Toutes les valeurs sont MESURÉES (aucune estimation
 * fictive) : `realtimeFactor` et `etaMs` restent nuls tant que la mesure n'est pas fiable.
 */
export interface TranscriptionProgressDetail {
  kind: 'transcription';
  stage: TranscriptionStage;
  /** Piste en cours (index audio), null hors transcription. */
  currentAudioIndex: number | null;
  /** Périphérique RÉELLEMENT utilisé par le modèle chargé (null avant le chargement). */
  device: 'cuda' | 'cpu' | null;
  computeType: string | null;
  /** Raison exacte d'un repli CPU après échec CUDA (null si aucun repli). */
  fallbackReason: string | null;
  /** Explication de ce repli (cause probable et correction), déduite du message d'origine. */
  fallbackHint: { summary: string; fix: string | null } | null;
  tracks: TrackProgress[];
  /** Audio transcrit pendant ce traitement (ms) et temps de transcription correspondant (ms). */
  processedAudioMs: number;
  transcribeElapsedMs: number;
  /** Audio traité / temps de traitement (ex. 20 = 20× plus rapide que le temps réel). */
  realtimeFactor: number | null;
  /** Temps restant estimé (ms), seulement lorsque la mesure de vitesse est fiable. */
  etaMs: number | null;
  updatedAt: string;
}

export type JobProgressDetail = TranscriptionProgressDetail;
