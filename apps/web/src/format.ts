/** Temps source (ms) → « hh:mm:ss.mmm ». */
export function formatSourceMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const h = Math.floor(safe / 3_600_000);
  const m = Math.floor((safe % 3_600_000) / 60_000);
  const s = Math.floor((safe % 60_000) / 1000);
  const milli = safe % 1000;
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)}.${p(milli, 3)}`;
}

/** Durée lisible : « 1 h 05 min », « 42 s ». */
export function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}

/** Taille lisible : « 38,2 Go », « 512 Mo ». */
export function formatBytes(bytes: number): string {
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = i === 0 || v >= 100 ? 0 : 1;
  return `${v.toFixed(digits).replace('.', ',')} ${units[i]}`;
}

export const ROLE_LABELS: Record<string, string> = {
  mic: 'Micro',
  discord: 'Discord',
  mix: 'Mix',
  game: 'Jeu',
  unknown: 'Piste',
};

/**
 * Périphérique RÉELLEMENT utilisé, d'après les blocs enregistrés.
 * « GPU » n'est affiché que si tous les blocs ont tourné sur CUDA.
 */
export function describeDevices(
  devicesUsed: readonly string[],
  fallbackError: string | null,
): string {
  const cuda = devicesUsed.includes('cuda');
  const cpu = devicesUsed.includes('cpu');
  if (cuda && cpu) return 'Mixte : GPU puis CPU (repli après échec CUDA)';
  if (cuda) return 'GPU (CUDA)';
  if (cpu) return fallbackError ? 'CPU (repli après échec CUDA)' : 'CPU';
  return '—';
}

export const STATUS_LABELS: Record<string, string> = {
  pending: 'En attente',
  running: 'En cours',
  completed: 'Terminée',
  failed: 'Échec',
  interrupted: 'Interrompue',
  cancelled: 'Annulée',
};

export const SUSPICION_LABELS: Record<string, string> = {
  no_speech: 'probablement pas de parole',
  low_logprob: 'faible confiance du modèle',
  repetition: 'texte répétitif',
  known_hallucination: 'phrase souvent inventée par Whisper',
};

export const JOB_STATUS_LABELS: Record<string, string> = {
  queued: 'en attente',
  running: 'en cours',
  succeeded: 'terminé',
  failed: 'échec',
  interrupted: 'interrompu',
  cancelled: 'annulé',
};

/** Libellés FACTUELS des signaux locaux (aucune émotion supposée). */
export const SIGNAL_LABELS: Record<string, string> = {
  turn_taking: 'changement d’interlocuteur',
  simultaneous_speech: 'parole simultanée',
  question: 'question transcrite',
  transcribed_laughter: 'mot lié au rire transcrit',
  interjection: 'interjection transcrite',
  loudness_peak: 'niveau sonore élevé',
  game_term: 'terme du jeu',
  instruction_like: 'ressemble à une consigne',
  doubtful_transcription: 'transcription douteuse',
};

export const FRAMING_STATUS_LABELS: Record<string, string> = {
  none: 'aucun profil : aucune image envoyée',
  not_validated: 'profil choisi mais non validé : aucune image envoyée',
  changed: 'profil modifié depuis sa validation : à revalider',
  missing: 'profil introuvable : aucune image envoyée',
  validated: 'profil validé',
};

export const formatUsd = (n: number) => `${n.toFixed(n < 1 ? 3 : 2)} $`;
