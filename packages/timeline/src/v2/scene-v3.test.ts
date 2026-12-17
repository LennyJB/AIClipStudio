/**
 * Scène partagée (aperçu et export) : extensions v3 (PR C4). Transition en cours (segment
 * entrant, progression, calques et aplats propres), couleur effective (passage, sinon clip ;
 * neutre ⇒ aucun filtre), vitesse (instant source du segment entrant).
 */
import { describe, expect, it } from 'vitest';
import { sceneAt, segmentColor } from './scene';
import { fixtureV2 } from './test-fixtures';
import { NEUTRAL_COLOR, type ClipProjectV2, type SegmentV2 } from './schema';

const O = {
  src: { width: 1920, height: 1080 },
  out: { width: 540, height: 960 },
  allowedAudioIndexes: [1],
  allowedCaptionRoles: ['mic' as const],
};
const src = (id: string, a: number, b: number, extra: Partial<SegmentV2> = {}): SegmentV2 =>
  ({ id, kind: 'source', srcStartMs: a, srcEndMs: b, speed: 1, ...extra }) as SegmentV2;
const doc = (segments: SegmentV2[], extra: Partial<ClipProjectV2> = {}): ClipProjectV2 => ({
  ...fixtureV2(),
  segments,
  ...extra,
});
const WARM = { brightness: 0.1, contrast: 1.2, saturation: 1.1, temperature: 0.5 };
const COLD = { brightness: 0, contrast: 1, saturation: 0.5, temperature: -0.5 };

describe('scène v3 : transitions', () => {
  // a : 0–5000 ; b entre à 4500 (fondu de 500 ms) et finit à 9500.
  const d = doc([
    src('a', 110_000, 115_000),
    src('b', 120_000, 125_000, { transitionIn: { kind: 'crossfade', durMs: 500 } }),
  ]);

  it('hors chevauchement : aucune transition', () => {
    expect(sceneAt(d, 4_499, O).transition).toBeNull();
    expect(sceneAt(d, 5_000, O).transition).toBeNull();
    expect(sceneAt(d, 1_000, O).transition).toBeNull();
  });

  it('pendant le chevauchement : instant au segment SORTANT, segment entrant décrit', () => {
    const s = sceneAt(d, 4_750, O);
    expect(s.position).toMatchObject({ kind: 'source', segmentId: 'a', srcMs: 114_750 });
    expect(s.transition).toMatchObject({
      kind: 'crossfade',
      progress: 0.5,
      position: { kind: 'source', segmentId: 'b', srcMs: 120_250, frozen: false },
    });
    expect(s.transition!.layers.length).toBeGreaterThan(0);
    expect(sceneAt(d, 4_500, O).transition!.progress).toBe(0);
    expect(sceneAt(d, 4_999, O).transition!.progress).toBeLessThan(1);
  });

  it('vitesse du segment entrant : instant source = début + écoulé × vitesse', () => {
    const fast = doc([
      src('a', 110_000, 115_000),
      src('b', 120_000, 126_000, { speed: 2, transitionIn: { kind: 'slide_left', durMs: 400 } }),
    ]);
    const s = sceneAt(fast, 4_800, O);
    expect(s.transition).toMatchObject({
      kind: 'slide_left',
      position: { segmentId: 'b', srcMs: 120_400 },
    });
  });

  it('arrêt sur image entrant : image figée', () => {
    const fr = doc([
      src('a', 110_000, 115_000),
      {
        id: 'f',
        kind: 'freeze',
        srcAtMs: 112_000,
        editDurMs: 2_000,
        transitionIn: { kind: 'fade_black', durMs: 300 },
      },
    ]);
    expect(sceneAt(fr, 4_800, O).transition).toMatchObject({
      kind: 'fade_black',
      position: { segmentId: 'f', srcMs: 112_000, frozen: true },
    });
  });

  it('aplats du segment entrant : calculés à SON instant source', () => {
    const masked = doc(
      [
        src('a', 110_000, 115_000),
        src('b', 120_000, 125_000, { transitionIn: { kind: 'crossfade', durMs: 500 } }),
      ],
      {
        masks: [
          {
            id: 'm1',
            rect: { x: 0.1, y: 0.1, w: 0.1, h: 0.1 },
            label: '',
            mode: 'opaque',
            srcRange: { srcStartMs: 119_000, srcEndMs: 121_000 },
          },
        ],
      },
    );
    const s = sceneAt(masked, 4_700, O);
    expect(s.masks).toHaveLength(0); // sortant : 114 700 ms, hors du masque
    expect(s.transition!.masks).toHaveLength(1); // entrant : 120 200 ms, masqué
  });
});

describe('scène v3 : couleur effective', () => {
  it('couleur du passage, sinon celle du clip ; neutre ou vide ⇒ aucune', () => {
    const d = doc(
      [
        src('a', 110_000, 115_000),
        src('b', 120_000, 125_000, { color: COLD }),
        { id: 'g', kind: 'gap', editDurMs: 1_000 },
        src('c', 126_000, 128_000, { color: NEUTRAL_COLOR }),
      ],
      { color: WARM },
    );
    expect(sceneAt(d, 1_000, O).color).toEqual(WARM);
    expect(sceneAt(d, 6_000, O).color).toEqual(COLD);
    expect(sceneAt(d, 10_500, O).color).toBeNull(); // vide
    expect(sceneAt(d, 12_000, O).color).toBeNull(); // passage neutre : remplace le clip
    expect(segmentColor(d, 'g')).toBeNull();
    expect(segmentColor(doc([src('a', 110_000, 115_000)]), 'a')).toBeNull();
  });

  it('transition : chaque segment garde sa couleur', () => {
    const d = doc(
      [
        src('a', 110_000, 115_000),
        src('b', 120_000, 125_000, {
          color: COLD,
          transitionIn: { kind: 'crossfade', durMs: 500 },
        }),
      ],
      { color: WARM },
    );
    const s = sceneAt(d, 4_800, O);
    expect(s.color).toEqual(WARM);
    expect(s.transition!.color).toEqual(COLD);
  });
});
