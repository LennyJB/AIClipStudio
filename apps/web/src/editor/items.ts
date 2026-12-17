/**
 * Éléments placés dans le temps (PR B) : calques, vidéos en calques, effets, effets sonores et
 * sous-titres ajoutés. Fonctions PURES qui transforment un geste de la timeline (déplacement,
 * rognage, suppression, copier-coller, duplication, ordre) en opérations `setEntity` /
 * `removeEntity` existantes. Un geste = UN lot (une entrée du journal), même pour plusieurs
 * éléments : annuler le défait d'un coup.
 */
import {
  resolveTiming,
  segmentsV2,
  totalEditDuration,
  type ClipProjectV2,
  type Operation,
  type Timing,
  type TimingV2,
} from '@acs/timeline';
import { GestureError, shortId, type Gesture } from './actions';
import type { Selection } from './ui-store';

/** Durée minimale d'un élément rogné (ms). */
export const MIN_ITEM_MS = 100;

export type ItemKind = 'overlay' | 'effect' | 'sfx' | 'video' | 'manual';
export interface ItemRef {
  kind: ItemKind;
  id: string;
}

const COLLECTION: Record<ItemKind, 'overlay' | 'effect' | 'sfx' | 'video' | 'manual'> = {
  overlay: 'overlay',
  effect: 'effect',
  sfx: 'sfx',
  video: 'video',
  manual: 'manual',
};

const LABEL: Record<ItemKind, string> = {
  overlay: 'calque',
  effect: 'effet',
  sfx: 'effet sonore',
  video: 'vidéo',
  manual: 'sous-titre ajouté',
};

type Entity = Record<string, unknown> & { id: string };

/** Entité et placement d'un élément (null : introuvable). */
export function itemEntity(
  d: ClipProjectV2,
  r: ItemRef,
): { entity: Entity; timing: TimingV2 } | null {
  const find = <T extends { id: string }>(list: readonly T[] | undefined) =>
    list?.find((x) => x.id === r.id) as (T & Entity) | undefined;
  if (r.kind === 'manual') {
    const m = find(d.captions.manual);
    return m
      ? {
          entity: m,
          timing: { anchor: 'source', srcStartMs: m.srcStartMs, srcEndMs: m.srcEndMs },
        }
      : null;
  }
  const e =
    r.kind === 'overlay'
      ? find(d.overlays)
      : r.kind === 'effect'
        ? find(d.effects)
        : r.kind === 'sfx'
          ? find(d.audio.sfx)
          : find(d.videos);
  return e ? { entity: e, timing: (e as unknown as { timing: TimingV2 }).timing } : null;
}

/** Sélection de la timeline → élément déplaçable (null : segment, piste, sous-titre transcrit…). */
export function toItemRef(d: ClipProjectV2, s: Selection): ItemRef | null {
  if (!('id' in s)) return null;
  if (s.kind === 'caption') {
    return d.captions.manual.some((m) => m.id === s.id) ? { kind: 'manual', id: s.id } : null;
  }
  if (s.kind === 'overlay' || s.kind === 'effect' || s.kind === 'sfx' || s.kind === 'video') {
    return { kind: s.kind, id: s.id };
  }
  return null;
}

export function toSelection(r: ItemRef): Selection {
  return r.kind === 'manual' ? { kind: 'caption', id: r.id } : { kind: r.kind, id: r.id };
}

/** Plage montage [début, fin[ couverte par un élément (toutes ses plages). */
export function itemSpan(
  d: ClipProjectV2,
  timing: TimingV2,
): { startMs: number; endMs: number } | null {
  const ranges = resolveTiming(segmentsV2(d.segments), timing as unknown as Timing).ranges;
  if (!ranges.length) return null;
  return {
    startMs: Math.min(...ranges.map((x) => x.editStartMs)),
    endMs: Math.max(...ranges.map((x) => x.editEndMs)),
  };
}

/**
 * Déplacement (`body`) ou rognage (`start` / `end`) d'un placement de `deltaMs` (temps montage).
 * Ancré au contenu : bornes source décalées d'autant. Ancré au montage : décalage et durée
 * (depuis le début ou depuis la fin). Jamais avant 0, jamais plus court que MIN_ITEM_MS.
 */
export function shiftTiming(
  t: TimingV2,
  edge: 'start' | 'end' | 'body',
  deltaMs: number,
): TimingV2 {
  const delta = Math.round(deltaMs);
  if (t.anchor === 'source') {
    if (edge === 'body') {
      const dd = Math.max(-t.srcStartMs, delta);
      return { ...t, srcStartMs: t.srcStartMs + dd, srcEndMs: t.srcEndMs + dd };
    }
    if (edge === 'start') {
      return {
        ...t,
        srcStartMs: Math.max(0, Math.min(t.srcEndMs - MIN_ITEM_MS, t.srcStartMs + delta)),
      };
    }
    return { ...t, srcEndMs: Math.max(t.srcStartMs + MIN_ITEM_MS, t.srcEndMs + delta) };
  }
  if (t.from === 'start') {
    if (edge === 'body') return { ...t, offsetMs: Math.max(0, t.offsetMs + delta) };
    if (edge === 'start') {
      const dd = Math.max(-t.offsetMs, Math.min(t.durMs - MIN_ITEM_MS, delta));
      return { ...t, offsetMs: t.offsetMs + dd, durMs: t.durMs - dd };
    }
    return { ...t, durMs: Math.max(MIN_ITEM_MS, t.durMs + delta) };
  }
  // Ancré à la fin du clip : début = fin − décalage − durée.
  if (edge === 'body') return { ...t, offsetMs: Math.max(0, t.offsetMs - delta) };
  if (edge === 'start') return { ...t, durMs: Math.max(MIN_ITEM_MS, t.durMs - delta) };
  const dd = Math.min(t.offsetMs, Math.max(MIN_ITEM_MS - t.durMs, delta));
  return { ...t, offsetMs: t.offsetMs - dd, durMs: t.durMs + dd };
}

/** Entité avec un nouveau placement (sous-titre ajouté : bornes source à plat). */
function withTiming(r: ItemRef, e: Entity, t: TimingV2): Entity {
  if (r.kind === 'manual') {
    if (t.anchor !== 'source')
      throw new GestureError('Un sous-titre ajouté reste ancré au contenu.');
    return { ...e, srcStartMs: t.srcStartMs, srcEndMs: t.srcEndMs };
  }
  return { ...e, timing: t };
}

const setOp = (r: ItemRef, entity: Entity): Operation =>
  ({ type: 'setEntity', collection: COLLECTION[r.kind], entity }) as unknown as Operation;

const plural = (n: number, one: string) => (n > 1 ? `${n} éléments` : one);

/** Déplacement groupé : tous les éléments du même décalage, en UN lot. */
export function moveItems(d: ClipProjectV2, refs: readonly ItemRef[], deltaMs: number): Gesture {
  const ops: Operation[] = [];
  for (const r of refs) {
    const it = itemEntity(d, r);
    if (!it) continue;
    ops.push(setOp(r, withTiming(r, it.entity, shiftTiming(it.timing, 'body', deltaMs))));
  }
  return { ops, summary: `${plural(ops.length, LABEL[refs[0]?.kind ?? 'overlay'])} déplacé(s)` };
}

/** Rognage d'un bord d'un élément. */
export function trimItem(
  d: ClipProjectV2,
  r: ItemRef,
  edge: 'start' | 'end',
  deltaMs: number,
): Gesture {
  const it = itemEntity(d, r);
  if (!it) throw new GestureError('Élément introuvable.');
  return {
    ops: [setOp(r, withTiming(r, it.entity, shiftTiming(it.timing, edge, deltaMs)))],
    summary: `${LABEL[r.kind]} rogné`,
  };
}

/** Suppression groupée (UN lot). Les médias restent dans la bibliothèque. */
export function deleteItems(d: ClipProjectV2, refs: readonly ItemRef[]): Gesture {
  const ops = refs
    .filter((r) => itemEntity(d, r))
    .map(
      (r) =>
        ({
          type: 'removeEntity',
          collection: COLLECTION[r.kind],
          id: r.id,
        }) as unknown as Operation,
    );
  return { ops, summary: `${plural(ops.length, LABEL[refs[0]?.kind ?? 'overlay'])} supprimé(s)` };
}

/** Presse-papiers de l'éditeur : copies des entités et de leur début montage. */
export interface ClipboardItem {
  kind: ItemKind;
  entity: Entity;
  startMs: number;
  endMs: number;
}

export function copyItems(d: ClipProjectV2, refs: readonly ItemRef[]): ClipboardItem[] {
  const out: ClipboardItem[] = [];
  for (const r of refs) {
    const it = itemEntity(d, r);
    const span = it && itemSpan(d, it.timing);
    if (it && span) out.push({ kind: r.kind, entity: structuredClone(it.entity), ...span });
  }
  return out;
}

const PREFIX: Record<ItemKind, string> = {
  overlay: 'ov',
  effect: 'fx',
  sfx: 'sfx',
  video: 'vid',
  manual: 'man',
};

/**
 * Collage : chaque copie reçoit un nouvel identifiant et est placée à `atMs` (écarts entre les
 * copies conservés). Le placement collé est ancré au montage (sous-titre ajouté : ancré au
 * contenu, décalé d'autant). UN lot.
 */
export function pasteItems(
  d: ClipProjectV2,
  clip: readonly ClipboardItem[],
  atMs: number,
  uuid: () => string,
): { gesture: Gesture; refs: ItemRef[] } {
  if (!clip.length) throw new GestureError('Rien à coller : copiez d’abord un élément (Ctrl+C).');
  const total = totalEditDuration(segmentsV2(d.segments));
  const first = Math.min(...clip.map((c) => c.startMs));
  const ops: Operation[] = [];
  const refs: ItemRef[] = [];
  for (const c of clip) {
    const id = shortId(PREFIX[c.kind], uuid);
    const start = Math.round(atMs + (c.startMs - first));
    if (start >= total) continue;
    const dur = Math.max(MIN_ITEM_MS, Math.min(c.endMs - c.startMs, total - start));
    const r = { kind: c.kind, id };
    let entity: Entity;
    if (c.kind === 'manual') {
      const delta = start - c.startMs;
      const m = c.entity as Entity & { srcStartMs: number; srcEndMs: number };
      entity = {
        ...m,
        id,
        srcStartMs: Math.max(0, m.srcStartMs + delta),
        srcEndMs: Math.max(0, m.srcStartMs + delta) + (m.srcEndMs - m.srcStartMs),
      };
    } else {
      entity = {
        ...c.entity,
        id,
        timing: { anchor: 'edit', from: 'start', offsetMs: start, durMs: dur },
      };
    }
    ops.push(setOp(r, entity));
    refs.push(r);
  }
  if (!ops.length)
    throw new GestureError('Collage impossible : la tête de lecture est en fin de clip.');
  return {
    gesture: { ops, summary: `${plural(ops.length, LABEL[clip[0]!.kind])} collé(s)` },
    refs,
  };
}

/** Duplication : copies placées juste après la fin du groupe. */
export function duplicateItems(
  d: ClipProjectV2,
  refs: readonly ItemRef[],
  uuid: () => string,
): { gesture: Gesture; refs: ItemRef[] } {
  const clip = copyItems(d, refs);
  if (!clip.length) throw new GestureError('Sélectionnez un élément à dupliquer.');
  const end = Math.max(...clip.map((c) => c.endMs));
  const r = pasteItems(d, clip, end, uuid);
  return {
    ...r,
    gesture: { ...r.gesture, summary: r.gesture.summary.replace('collé', 'dupliqué') },
  };
}

/**
 * Ordre d'empilement (piste compatible : calques et vidéos) : `+1` avance, `-1` recule, borné à
 * [0, 20]. UN lot.
 */
export function restackItems(d: ClipProjectV2, refs: readonly ItemRef[], dir: 1 | -1): Gesture {
  const ops: Operation[] = [];
  for (const r of refs) {
    if (r.kind !== 'overlay' && r.kind !== 'video') continue;
    const it = itemEntity(d, r);
    if (!it) continue;
    const z = Math.max(0, Math.min(20, (it.entity['z'] as number) + dir));
    if (z !== it.entity['z']) ops.push(setOp(r, { ...it.entity, z }));
  }
  return {
    ops,
    summary: dir > 0 ? 'calque avancé' : 'calque reculé',
  };
}

/** Bords (temps montage) de tous les éléments, sauf ceux exclus : cibles d'aimantation. */
export function itemEdges(d: ClipProjectV2, exclude: readonly ItemRef[] = []): number[] {
  const skip = new Set(exclude.map((r) => `${r.kind}:${r.id}`));
  const out: number[] = [];
  const add = (kind: ItemKind, id: string, t: TimingV2) => {
    if (skip.has(`${kind}:${id}`)) return;
    for (const x of resolveTiming(segmentsV2(d.segments), t as unknown as Timing).ranges) {
      out.push(x.editStartMs, x.editEndMs);
    }
  };
  for (const o of d.overlays) add('overlay', o.id, o.timing);
  for (const e of d.effects) add('effect', e.id, e.timing);
  for (const s of d.audio.sfx) add('sfx', s.id, s.timing);
  for (const v of d.videos ?? []) add('video', v.id, v.timing);
  for (const m of d.captions.manual) {
    add('manual', m.id, { anchor: 'source', srcStartMs: m.srcStartMs, srcEndMs: m.srcEndMs });
  }
  return out;
}
