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
  | 'detect_content_types';

/**
 * File d'exécution :
 *  - `heavy`       : long, en arrière-plan (extraction complète, transcription sur GPU) ;
 *  - `interactive` : préparation de clip (pistes de montage, formes d'onde) ;
 *  - `analysis`    : analyse éditoriale (préparation locale légère, puis appels réseau à
 *                    l'étape 4b), indépendante du GPU.
 */
export type JobLane = 'heavy' | 'interactive' | 'analysis';
