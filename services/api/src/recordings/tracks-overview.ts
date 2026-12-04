import { selectEditorTracks, selectTranscriptionTracks } from '@acs/media';
import type { AudioTrackDto } from './repository';

/** Durée d'un extrait d'écoute d'une piste (vérification de son rôle). */
export const TRACK_PREVIEW_MS = 30_000;

export interface TrackTranscriptionState {
  id: string;
  model: string;
  status: string;
  completedAt: string | null;
}

export interface TrackOverview extends AudioTrackDto {
  /** Rôle confirmé explicitement par le créateur (sinon : déduit, donc à vérifier). */
  confirmed: boolean;
  /** Piste transcrite par défaut avec les rôles ACTUELS (voix séparées, sinon le mix). */
  usedForTranscription: boolean;
  /** Piste utilisée au montage avec les rôles actuels. */
  usedForEditing: boolean;
  /** Transcription terminée la plus récente de cette piste (tous modèles), sinon la plus récente. */
  transcription: TrackTranscriptionState | null;
  /** Piste à transcrire selon les rôles actuels, sans transcription terminée. */
  needsTranscription: boolean;
}

/**
 * État des pistes d'un enregistrement pour leur vérification : rôle et provenance, usage
 * (transcription, montage) d'après les rôles ACTUELS, et transcriptions existantes. Les
 * transcriptions sont liées à la PISTE, pas au rôle : corriger un rôle ne les invalide pas, et
 * seules les pistes de voix encore jamais transcrites restent à transcrire.
 */
export function tracksOverview(
  tracks: readonly AudioTrackDto[],
  transcriptions: readonly {
    id: string;
    audioIndex: number;
    model: string;
    status: string;
    completedAt: string | null;
    createdAt: string;
  }[],
): TrackOverview[] {
  const forTranscription = new Set(selectTranscriptionTracks(tracks).map((t) => t.audioIndex));
  const forEditing = new Set(selectEditorTracks(tracks).map((t) => t.audioIndex));
  return tracks.map((t) => {
    const runs = transcriptions
      .filter((r) => r.audioIndex === t.audioIndex)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const done = runs.find((r) => r.status === 'completed');
    const shown = done ?? runs[0] ?? null;
    const usedForTranscription = forTranscription.has(t.audioIndex);
    return {
      ...t,
      confirmed: t.roleSource === 'override',
      usedForTranscription,
      usedForEditing: forEditing.has(t.audioIndex),
      transcription: shown
        ? {
            id: shown.id,
            model: shown.model,
            status: shown.status,
            completedAt: shown.completedAt,
          }
        : null,
      needsTranscription: usedForTranscription && !done,
    };
  });
}
