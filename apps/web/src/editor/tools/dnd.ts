/**
 * Glisser-déposer de l'éditeur (PR B) : du panneau d'outils vers la timeline ou l'aperçu. Le
 * contenu glissé est décrit par une charge JSON (type MIME propre à l'éditeur) ; le dépôt crée
 * l'élément à l'instant visé avec les MÊMES gestes que les boutons (opérations existantes,
 * validées par le réducteur partagé). Aucune donnée glissée depuis l'extérieur n'est acceptée.
 */
import {
  editToSource,
  segmentsV2,
  type ClipProjectV2,
  type ColorAdjust,
  type EditMs,
  type EffectTypeV2,
  type TransitionKind,
} from '@acs/timeline';
import {
  addEffect,
  addImageOverlay,
  addManualCaption,
  addSfx,
  addTextOverlay,
  addVideoOverlay,
  GestureError,
  setClipColor,
  setSegmentColor,
  setTransition,
  type Gesture,
  type PickedAsset,
} from '../actions';

/** Type MIME des glissements internes à l'éditeur. */
export const TOOL_MIME = 'application/x-acs-editor-tool';

export type ToolPayload =
  | { type: 'image'; asset: PickedAsset; as: 'image' | 'meme' }
  | { type: 'video'; asset: PickedAsset }
  | { type: 'sfx'; asset: PickedAsset }
  | { type: 'effect'; effect: EffectTypeV2 }
  | { type: 'text'; text: string }
  | { type: 'caption'; text: string }
  | { type: 'transition'; kind: TransitionKind; durMs: number }
  | { type: 'filter'; name: string; color: ColorAdjust };

/** Où tombe le dépôt. */
export interface DropTarget {
  /** Instant montage visé (ms). */
  atMs: number;
  /** Segment survolé (timeline, piste vidéo) : cible des transitions et des filtres. */
  segmentId?: string | undefined;
  /**
   * Point de l'aperçu (fractions 0..1 de l'image 9:16) : centre du calque déposé. Absent :
   * position par défaut.
   */
  point?: { x: number; y: number } | undefined;
}

export function setToolPayload(e: { dataTransfer: DataTransfer | null }, p: ToolPayload) {
  if (!e.dataTransfer) return;
  e.dataTransfer.setData(TOOL_MIME, JSON.stringify(p));
  e.dataTransfer.effectAllowed = 'copy';
}

/** Un glissement venant du panneau d'outils ? (lisible pendant le survol, sans les données) */
export function isToolDrag(e: { dataTransfer: DataTransfer | null }): boolean {
  return !!e.dataTransfer && [...e.dataTransfer.types].includes(TOOL_MIME);
}

export function readToolPayload(e: { dataTransfer: DataTransfer | null }): ToolPayload | null {
  const raw = e.dataTransfer?.getData(TOOL_MIME);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as ToolPayload;
    return typeof p === 'object' && p && 'type' in p ? p : null;
  } catch {
    return null;
  }
}

/** Centre le cadre d'un calque sur le point déposé, borné à l'image. */
function centerOn<F extends { x: number; y: number; w: number; h: number }>(
  frame: F,
  point: { x: number; y: number } | undefined,
): F {
  if (!point) return frame;
  const r = (v: number) => Math.round(v * 10_000) / 10_000;
  return {
    ...frame,
    x: r(Math.min(1 - frame.w, Math.max(0, point.x - frame.w / 2))),
    y: r(Math.min(1 - frame.h, Math.max(0, point.y - frame.h / 2))),
  };
}

/** Recentre le cadre de l'entité créée (calque image ou vidéo) sur le point de dépôt. */
function placeFrame(g: Gesture, point: DropTarget['point']): Gesture {
  if (!point) return g;
  return {
    ...g,
    ops: g.ops.map((op) => {
      const o = op as {
        type: string;
        entity?: { frame?: { x: number; y: number; w: number; h: number } };
      };
      if (o.type !== 'setEntity' || !o.entity?.frame) return op;
      return { ...o, entity: { ...o.entity, frame: centerOn(o.entity.frame, point) } } as typeof op;
    }),
  };
}

/**
 * Dépôt → geste (UN lot). Transition : sur le passage survolé (son entrée). Filtre : sur le
 * passage survolé, sinon sur tout le clip. Les autres : créés à l'instant visé.
 */
export function dropGesture(
  d: ClipProjectV2,
  p: ToolPayload,
  target: DropTarget,
  uuid: () => string,
): Gesture {
  const t = Math.max(0, Math.round(target.atMs));
  switch (p.type) {
    case 'image':
      return placeFrame(addImageOverlay(d, t, p.asset, p.as, uuid), target.point);
    case 'video':
      return placeFrame(addVideoOverlay(d, t, p.asset, uuid), target.point);
    case 'sfx':
      return addSfx(d, t, p.asset, uuid);
    case 'effect':
      return addEffect(d, p.effect, t, uuid);
    case 'text':
      return placeFrame(addTextOverlay(d, t, p.text, uuid), target.point);
    case 'caption':
      return addManualCaption(d, t, p.text, uuid);
    case 'transition': {
      const id = target.segmentId ?? segmentIdAt(d, t);
      if (!id) throw new GestureError('Déposez la transition sur un passage de la piste vidéo.');
      return setTransition(d, id, { kind: p.kind, durMs: p.durMs });
    }
    case 'filter': {
      if (target.segmentId) return setSegmentColor(d, target.segmentId, p.color);
      return setClipColor(p.color);
    }
  }
}

/** Passage (hors vide) à l'instant montage `t`. */
function segmentIdAt(d: ClipProjectV2, t: number): string | null {
  const pos = editToSource(segmentsV2(d.segments), t as EditMs);
  return pos?.kind === 'source' ? pos.segmentId : null;
}
