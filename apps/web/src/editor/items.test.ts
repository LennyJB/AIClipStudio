/**
 * Gestes de la timeline (PR B) : déplacement, rognage, suppression, copier-coller, duplication et
 * ordre des éléments, ainsi que le rognage à la tête de lecture (Q / W) et le glisser-déposer.
 * Chaque geste est UN lot, validé par le réducteur partagé.
 */
import { describe, expect, it } from 'vitest';
import {
  applyBatch,
  placeSegments,
  segmentsV2,
  type ClipProjectV2,
  type SegmentV2,
  type TimingV2,
} from '@acs/timeline';
import { fixtureV2 } from '../../../../packages/timeline/src/v2/test-fixtures';
import { addEffect, addTextOverlay, GestureError, trimToPlayhead } from './actions';
import {
  copyItems,
  deleteItems,
  duplicateItems,
  itemEdges,
  itemEntity,
  itemSpan,
  MIN_ITEM_MS,
  moveItems,
  pasteItems,
  restackItems,
  shiftTiming,
  toItemRef,
  trimItem,
  type ItemRef,
} from './items';
import { dropGesture, readToolPayload, setToolPayload, TOOL_MIME } from './tools/dnd';
import { transitionCuts } from './tools/ToolPanel';

let n = 0;
const uuid = () => `${String(++n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const src = (id: string, a: number, b: number): SegmentV2 => ({
  id,
  kind: 'source',
  srcStartMs: a,
  srcEndMs: b,
  speed: 1,
});
const base = (): ClipProjectV2 => ({
  ...fixtureV2(),
  segments: [src('a', 110_000, 115_000), src('b', 120_000, 125_000)],
});
const apply = (d: ClipProjectV2, g: { ops: unknown[] }) => applyBatch(d, g.ops).doc;

/** Document avec un calque texte (1 s) et un effet éclair (2 s). */
function withItems() {
  let d = base();
  d = apply(d, addTextOverlay(d, 1_000, 'Salut', uuid));
  d = apply(d, addEffect(d, 'flash', 2_000, uuid));
  const ov: ItemRef = { kind: 'overlay', id: d.overlays[0]!.id };
  const fx: ItemRef = { kind: 'effect', id: d.effects[0]!.id };
  return { d, ov, fx };
}
const span = (d: ClipProjectV2, r: ItemRef) => itemSpan(d, itemEntity(d, r)!.timing)!;

describe('placement : déplacement et rognage', () => {
  const edit: TimingV2 = { anchor: 'edit', from: 'start', offsetMs: 1_000, durMs: 2_000 };
  const fromEnd: TimingV2 = { anchor: 'edit', from: 'end', offsetMs: 1_000, durMs: 2_000 };
  const source: TimingV2 = { anchor: 'source', srcStartMs: 111_000, srcEndMs: 112_000 };

  it('ancré au montage (depuis le début)', () => {
    expect(shiftTiming(edit, 'body', 500)).toMatchObject({ offsetMs: 1_500, durMs: 2_000 });
    expect(shiftTiming(edit, 'body', -5_000)).toMatchObject({ offsetMs: 0 });
    expect(shiftTiming(edit, 'start', 300)).toMatchObject({ offsetMs: 1_300, durMs: 1_700 });
    expect(shiftTiming(edit, 'start', 5_000)).toMatchObject({ durMs: MIN_ITEM_MS });
    expect(shiftTiming(edit, 'end', -300)).toMatchObject({ offsetMs: 1_000, durMs: 1_700 });
  });

  it('ancré à la fin du clip : même sens à l’écran', () => {
    // Début = fin − décalage − durée : glisser vers la droite diminue le décalage.
    expect(shiftTiming(fromEnd, 'body', 400)).toMatchObject({ offsetMs: 600, durMs: 2_000 });
    expect(shiftTiming(fromEnd, 'start', 400)).toMatchObject({ offsetMs: 1_000, durMs: 1_600 });
    expect(shiftTiming(fromEnd, 'end', 400)).toMatchObject({ offsetMs: 600, durMs: 2_400 });
  });

  it('ancré au contenu : bornes source décalées, jamais plus court que le minimum', () => {
    expect(shiftTiming(source, 'body', 250)).toEqual({
      anchor: 'source',
      srcStartMs: 111_250,
      srcEndMs: 112_250,
    });
    expect(shiftTiming(source, 'start', 2_000)).toMatchObject({
      srcStartMs: 112_000 - MIN_ITEM_MS,
    });
    expect(shiftTiming(source, 'end', -2_000)).toMatchObject({ srcEndMs: 111_000 + MIN_ITEM_MS });
  });
});

describe('gestes groupés : UN lot', () => {
  it('déplacement de plusieurs éléments : même décalage, un seul lot valide', () => {
    const { d, ov, fx } = withItems();
    const g = moveItems(d, [ov, fx], 700);
    expect(g.ops).toHaveLength(2);
    expect(g.summary).toBe('2 éléments déplacé(s)');
    const out = apply(d, g);
    expect(span(out, ov).startMs - span(d, ov).startMs).toBe(700);
    expect(span(out, fx).startMs - span(d, fx).startMs).toBe(700);
  });

  it('rognage du bord d’un élément', () => {
    const { d, ov } = withItems();
    const out = apply(d, trimItem(d, ov, 'end', -500));
    expect(span(out, ov).endMs).toBe(span(d, ov).endMs - 500);
    expect(span(out, ov).startMs).toBe(span(d, ov).startMs);
  });

  it('suppression groupée', () => {
    const { d, ov, fx } = withItems();
    const out = apply(d, deleteItems(d, [ov, fx]));
    expect(out.overlays).toHaveLength(0);
    expect(out.effects).toHaveLength(0);
  });

  it('copier puis coller à la tête de lecture : nouveaux identifiants, écarts conservés', () => {
    const { d, ov, fx } = withItems();
    const clip = copyItems(d, [ov, fx]);
    const gap = span(d, fx).startMs - span(d, ov).startMs;
    const r = pasteItems(d, clip, 6_000, uuid);
    expect(r.gesture.ops).toHaveLength(2);
    const out = apply(d, r.gesture);
    expect(out.overlays).toHaveLength(2);
    expect(out.effects).toHaveLength(2);
    const [pov, pfx] = r.refs;
    expect(pov!.id).not.toBe(ov.id);
    expect(span(out, pov!).startMs).toBe(6_000);
    expect(span(out, pfx!).startMs - span(out, pov!).startMs).toBe(gap);
    expect(() => pasteItems(d, [], 0, uuid)).toThrow(GestureError);
  });

  it('dupliquer : copies juste après la fin du groupe', () => {
    const { d, ov } = withItems();
    const r = duplicateItems(d, [ov], uuid);
    const out = apply(d, r.gesture);
    expect(span(out, r.refs[0]!).startMs).toBe(span(d, ov).endMs);
    expect(r.gesture.summary).toContain('dupliqué');
  });

  it('ordre d’empilement : calques seulement, borné', () => {
    const { d, ov, fx } = withItems();
    const out = apply(d, restackItems(d, [ov, fx], 1));
    expect(out.overlays[0]!.z).toBe(d.overlays[0]!.z + 1);
    expect(restackItems(d, [ov], -1).ops).toHaveLength(0); // déjà à 0
  });

  it('sous-titre ajouté : déplaçable comme un élément (bornes source)', () => {
    const d0 = base();
    const d = apply(d0, {
      ops: [
        {
          type: 'setEntity',
          collection: 'manual',
          entity: {
            id: 'm1',
            origin: 'creator',
            text: 'GG',
            srcStartMs: 111_000,
            srcEndMs: 112_000,
            style: null,
            position: null,
          },
        },
      ],
    });
    const ref = toItemRef(d, { kind: 'caption', id: 'm1' })!;
    expect(ref).toEqual({ kind: 'manual', id: 'm1' });
    const out = apply(d, moveItems(d, [ref], 500));
    expect(out.captions.manual[0]).toMatchObject({ srcStartMs: 111_500, srcEndMs: 112_500 });
    // Segment, sous-titre transcrit : pas des éléments déplaçables en groupe.
    expect(toItemRef(d, { kind: 'segment', id: 'a' })).toBeNull();
  });

  it('aimantation : bords des AUTRES éléments', () => {
    const { d, ov, fx } = withItems();
    const all = itemEdges(d);
    expect(all).toContain(span(d, ov).startMs);
    expect(all).toContain(span(d, fx).endMs);
    expect(itemEdges(d, [ov])).not.toContain(span(d, ov).startMs);
  });
});

describe('rognage à la tête de lecture (Q / W)', () => {
  it('Q supprime le début du passage, W la fin', () => {
    const d = base();
    const q = apply(d, trimToPlayhead(d, 1_500, 'start'));
    expect(q.segments[0]).toMatchObject({ srcStartMs: 111_500, srcEndMs: 115_000 });
    const w = apply(d, trimToPlayhead(d, 6_000, 'end'));
    expect(w.segments[1]).toMatchObject({ srcStartMs: 120_000, srcEndMs: 121_000 });
  });

  it('trop près d’un bord : refus explicite', () => {
    const d = base();
    expect(() => trimToPlayhead(d, 4_950, 'start')).toThrow(GestureError);
    expect(() => trimToPlayhead(d, 0, 'start')).toThrow(GestureError);
  });
});

describe('glisser-déposer', () => {
  const fakeTransfer = () => {
    const data = new Map<string, string>();
    return {
      setData: (k: string, v: string) => data.set(k, v),
      getData: (k: string) => data.get(k) ?? '',
      get types() {
        return [...data.keys()];
      },
      effectAllowed: 'all',
    } as unknown as DataTransfer;
  };

  it('charge écrite puis relue ; un contenu externe est ignoré', () => {
    const dt = fakeTransfer();
    setToolPayload({ dataTransfer: dt }, { type: 'effect', effect: 'flash' });
    expect(dt.types).toEqual([TOOL_MIME]);
    expect(readToolPayload({ dataTransfer: dt })).toEqual({ type: 'effect', effect: 'flash' });
    const ext = fakeTransfer();
    ext.setData('text/plain', 'bonjour');
    expect(readToolPayload({ dataTransfer: ext })).toBeNull();
    ext.setData(TOOL_MIME, '{pas du json');
    expect(readToolPayload({ dataTransfer: ext })).toBeNull();
  });

  it('effet déposé à l’instant visé', () => {
    const d = base();
    const out = apply(
      d,
      dropGesture(d, { type: 'effect', effect: 'flash' }, { atMs: 3_000 }, uuid),
    );
    expect(out.effects[0]!.timing).toMatchObject({ anchor: 'edit', offsetMs: 3_000 });
  });

  it('texte déposé sur l’aperçu : cadre centré sur le point, borné à l’image', () => {
    const d = base();
    const out = apply(
      d,
      dropGesture(d, { type: 'text', text: 'Yo' }, { atMs: 0, point: { x: 0.5, y: 0.99 } }, uuid),
    );
    const f = out.overlays[0]!.frame;
    expect(f.x + f.w / 2).toBeCloseTo(0.5, 3);
    expect(f.y + f.h).toBeLessThanOrEqual(1);
  });

  it('transition déposée sur un passage ; filtre sur un passage ou sur tout le clip', () => {
    const d = base();
    const t = apply(
      d,
      dropGesture(
        d,
        { type: 'transition', kind: 'crossfade', durMs: 400 },
        { atMs: 6_000, segmentId: 'b' },
        uuid,
      ),
    );
    expect(t.segments[1]).toMatchObject({ transitionIn: { kind: 'crossfade', durMs: 400 } });
    const warm = { brightness: 0, contrast: 1, saturation: 1.2, temperature: 0.4 };
    const seg = apply(
      d,
      dropGesture(
        d,
        { type: 'filter', name: 'Chaud', color: warm },
        { atMs: 0, segmentId: 'a' },
        uuid,
      ),
    );
    expect(seg.segments[0]).toMatchObject({ color: warm });
    const clip = apply(
      d,
      dropGesture(d, { type: 'filter', name: 'Chaud', color: warm }, { atMs: 0 }, uuid),
    );
    expect(clip.color).toEqual(warm);
    // Premier passage : aucune transition d'entrée possible.
    expect(() =>
      dropGesture(d, { type: 'transition', kind: 'crossfade', durMs: 400 }, { atMs: 100 }, uuid),
    ).toThrow(GestureError);
  });

  it('coupes proposées dans l’onglet Transitions (jamais après un vide)', () => {
    const d: ClipProjectV2 = {
      ...base(),
      segments: [
        src('a', 110_000, 115_000),
        src('b', 120_000, 125_000),
        { id: 'g', kind: 'gap', editDurMs: 500 },
        src('c', 126_000, 130_000),
      ],
    };
    const cuts = transitionCuts(d);
    expect(cuts.map((c) => c.segmentId)).toEqual(['b']);
    expect(cuts[0]!.atMs).toBe(placeSegments(segmentsV2(d.segments))[1]!.editStartMs);
    expect(cuts[0]!.maxMs).toBeLessThanOrEqual(2_000);
  });
});
