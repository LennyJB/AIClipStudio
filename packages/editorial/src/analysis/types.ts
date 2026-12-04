/**
 * Données d'entrée de l'analyse locale (étape 4a). Tous les temps sont en SourceMs :
 * millisecondes sur la timeline de l'enregistrement original.
 */

/**
 * Qui parle, d'après le rôle de la piste : le créateur (micro), ses coéquipiers (Discord), les
 * joueurs EN JEU (piste « Jeu » que le créateur a déclarée porteuse de voix), ou un mélange.
 */
export type Speaker = 'creator' | 'teammates' | 'players' | 'mixed';

/** Code court affiché dans le contenu préparé. */
export const SPEAKER_CODES: Record<Speaker, string> = {
  creator: 'MIC',
  teammates: 'DSC',
  players: 'JEU',
  mixed: 'MIX',
};

/** Autres personnes que le créateur sur une piste SÉPARÉE (coéquipiers ou joueurs en jeu). */
export const isOtherVoice = (s: Speaker | undefined) => s === 'teammates' || s === 'players';

export interface AnalysisWord {
  startMs: number;
  endMs: number;
  word: string;
  probability: number;
}

export interface AnalysisSegment {
  /** Identifiant stable du segment en base (référencé par les preuves à l'étape 4b). */
  id: number;
  speaker: Speaker;
  audioIndex: number;
  startMs: number;
  endMs: number;
  text: string;
  suspicionScore: number;
  suspicionReasons: readonly string[];
  words: readonly AnalysisWord[];
}

/** Énergie d'une piste de voix, lue dans la forme d'onde (paires min/max 8 bits). */
export interface EnergyTrack {
  speaker: Speaker;
  audioIndex: number;
  pointsPerSecond: number;
  /** Paires min/max entrelacées (-128..127). */
  peaks: Int8Array;
}

export interface TimeRange {
  startMs: number;
  endMs: number;
}
