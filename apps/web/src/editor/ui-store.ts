/**
 * État d'interface de l'éditeur (non persistant, jamais envoyé) : tête de lecture, lecture,
 * sélection, zoom et défilement de la timeline.
 */
import { createStore } from 'zustand/vanilla';

export type Selection =
  | { kind: 'segment'; id: string }
  | { kind: 'caption'; id: string }
  | { kind: 'effect'; id: string }
  | { kind: 'overlay'; id: string }
  | { kind: 'sfx'; id: string }
  | { kind: 'video'; id: string }
  | { kind: 'mask'; id: string }
  | { kind: 'layer'; id: string }
  | { kind: 'track'; audioIndex: number };

export interface UiState {
  playheadMs: number;
  playing: boolean;
  /** Pistes de l'enregistrement réellement jouées par Web Audio (vide à l'arrêt). */
  playingTracks: number[];
  /** Pistes dont le son décodé est en mémoire (libéré dès qu'une piste n'est plus autorisée). */
  loadedTracks: number[];
  /** Vitesse J/K/L : négative (retour), 0 (arrêt), positive. Seule la lecture ×1 est sonorisée. */
  shuttle: number;
  selection: Selection | null;
  /**
   * Multi-sélection (Maj / Ctrl + clic, rectangle) : tous les éléments sélectionnés, l'élément
   * principal (`selection`, montré dans l'inspecteur) compris.
   */
  multi: Selection[];
  /** Pixels par seconde de la timeline. */
  pxPerSec: number;
  scrollPx: number;
  snapping: boolean;
  setPlayhead(ms: number): void;
  setPlaying(p: boolean): void;
  setPlayingTracks(t: number[]): void;
  setLoadedTracks(t: number[]): void;
  select(s: Selection | null): void;
  /** Ajoute ou retire un élément de la multi-sélection (Maj / Ctrl + clic). */
  toggle(s: Selection): void;
  /** Remplace la multi-sélection (rectangle). */
  selectMany(list: Selection[]): void;
  setZoom(pxPerSec: number): void;
  setScroll(px: number): void;
  setShuttle(v: number): void;
  toggleSnapping(): void;
}

/** Même élément sélectionné ? */
export function sameSelection(a: Selection, b: Selection): boolean {
  if (a.kind !== b.kind) return false;
  if ('id' in a && 'id' in b) return a.id === b.id;
  return 'audioIndex' in a && 'audioIndex' in b && a.audioIndex === b.audioIndex;
}

export const MIN_PX_PER_SEC = 10;
export const MAX_PX_PER_SEC = 600;

export function createUiStore() {
  return createStore<UiState>()((set) => ({
    playheadMs: 0,
    playing: false,
    playingTracks: [],
    loadedTracks: [],
    shuttle: 0,
    selection: null,
    multi: [],
    pxPerSec: 60,
    scrollPx: 0,
    snapping: true,
    setPlayhead: (ms) => set({ playheadMs: Math.max(0, Math.round(ms)) }),
    // À l'arrêt, plus aucune piste n'est jouée.
    setPlaying: (playing) => set(playing ? { playing } : { playing, playingTracks: [] }),
    setPlayingTracks: (playingTracks) => set({ playingTracks }),
    setLoadedTracks: (loadedTracks) => set({ loadedTracks }),
    select: (selection) => set({ selection, multi: selection ? [selection] : [] }),
    toggle: (x) =>
      set((st) => {
        const has = st.multi.some((m) => sameSelection(m, x));
        const multi = has ? st.multi.filter((m) => !sameSelection(m, x)) : [...st.multi, x];
        return { multi, selection: has ? (multi.at(-1) ?? null) : x };
      }),
    selectMany: (multi) => set({ multi, selection: multi.at(-1) ?? null }),
    setZoom: (px) => set({ pxPerSec: Math.min(MAX_PX_PER_SEC, Math.max(MIN_PX_PER_SEC, px)) }),
    setScroll: (scrollPx) => set({ scrollPx: Math.max(0, scrollPx) }),
    setShuttle: (shuttle) => set({ shuttle }),
    toggleSnapping: () => set((s) => ({ snapping: !s.snapping })),
  }));
}

export type UiStore = ReturnType<typeof createUiStore>;
