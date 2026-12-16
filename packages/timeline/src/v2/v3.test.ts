/**
 * Extensions v3 du document (PR C1) : vitesse, transitions (chevauchement), couleur, vidéos en
 * calques. Règle centrale : un document qui n'en utilise aucune reste EXACTEMENT un document v2
 * (même JSON, même empreinte), pour que les journaux d'édition existants restent valides.
 */
import { describe, expect, it } from 'vitest';
import { editMs, editToSource, placeSegments, totalEditDuration } from '../time';
import { checkInvariants } from './invariants';
import { applyBatch, applyOperation, documentFingerprint, OpError, type Operation } from './ops';
import {
  ClipProjectV2Schema,
  NEUTRAL_COLOR,
  segmentsV2,
  type ClipProjectV2,
  type VideoOverlay,
} from './schema';
import { fixtureV2 } from './test-fixtures';
import { projectToV1 } from './v1-compat';

const fp = documentFingerprint;
const segs = (d: ClipProjectV2) => segmentsV2(d.segments);
const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    if (e instanceof OpError) return e.code;
    throw e;
  }
  return null;
};

/** Trois passages de 8 s, 7,8 s et 8 s (coupes à 118 et 125,8 s). */
function threeSegments(): ClipProjectV2 {
  const d = fixtureV2();
  const first = d.segments[0]!.id;
  return applyBatch(d, [
    { type: 'splitSegment', segmentId: first, atSrcMs: 118_000, newId: 's2' },
    { type: 'splitSegment', segmentId: 's2', atSrcMs: 125_800, newId: 's3' },
  ]).doc;
}

const crossfade = (durMs: number) => ({ kind: 'crossfade' as const, durMs });

/** Applique puis annule : le document redevient exactement l'original (empreinte comprise). */
function roundTrip(d: ClipProjectV2, op: Operation) {
  const a = applyOperation(d, op);
  const back = applyOperation(a.doc, a.inverse).doc;
  expect(fp(back)).toBe(fp(d));
  expect(back.schemaVersion).toBe(d.schemaVersion);
  return a.doc;
}

describe('document v3 : compatibilité v2', () => {
  it('sans extension : schemaVersion 2, JSON et empreinte inchangés par les opérations v2', () => {
    const d = threeSegments();
    expect(d.schemaVersion).toBe(2);
    for (const s of d.segments) {
      expect(Object.keys(s)).not.toContain('transitionIn');
      expect(Object.keys(s)).not.toContain('color');
    }
    expect(Object.keys(d)).not.toContain('videos');
    expect(Object.keys(d)).not.toContain('color');
    // Un document v2 stocké se relit tel quel avec le schéma v3.
    expect(fp(ClipProjectV2Schema.parse(JSON.parse(JSON.stringify(d))))).toBe(fp(d));
  });

  it('schemaVersion incohérent avec le contenu : refusé par le schéma', () => {
    const d = threeSegments();
    expect(ClipProjectV2Schema.safeParse({ ...d, schemaVersion: 3 }).success).toBe(false);
    const v3 = applyOperation(d, { type: 'setSegmentStyle', segmentId: 's2', speed: 2 }).doc;
    expect(ClipProjectV2Schema.safeParse({ ...v3, schemaVersion: 2 }).success).toBe(false);
  });
});

describe('vitesse', () => {
  it('2× : le passage dure deux fois moins ; version 3 ; annuler revient au document v2 exact', () => {
    const d = threeSegments();
    const before = totalEditDuration(segs(d));
    const fast = roundTrip(d, { type: 'setSegmentStyle', segmentId: 's2', speed: 2 });
    expect(fast.schemaVersion).toBe(3);
    expect(totalEditDuration(segs(fast))).toBe(before - 3_900);
  });

  it('hors de 0,5–2×, ou sur un arrêt sur image ou un vide : refus', () => {
    const d = threeSegments();
    expect(
      code(() => applyOperation(d, { type: 'setSegmentStyle', segmentId: 's2', speed: 3 })),
    ).toBe('VALIDATION_FAILED');
    const lifted = applyOperation(d, { type: 'liftDelete', segmentId: 's2', gapId: 'g' }).doc;
    expect(
      code(() => applyOperation(lifted, { type: 'setSegmentStyle', segmentId: 'g', speed: 1.5 })),
    ).toBe('VALIDATION_FAILED');
  });
});

describe('transitions (chevauchement)', () => {
  it('le passage commence avant la fin du précédent ; le clip raccourcit de la transition', () => {
    const d = threeSegments();
    const before = totalEditDuration(segs(d));
    const t = roundTrip(d, {
      type: 'setSegmentStyle',
      segmentId: 's2',
      transitionIn: crossfade(500),
    });
    expect(t.schemaVersion).toBe(3);
    const [a, b] = placeSegments(segs(t));
    expect(b!.editStartMs).toBe(a!.editEndMs - 500);
    expect(totalEditDuration(segs(t))).toBe(before - 500);
    // Pendant la transition, l'instant appartient au passage SORTANT.
    expect(editToSource(segs(t), editMs(a!.editEndMs - 100))).toMatchObject({
      segmentId: a!.segment.id,
    });
    expect(editToSource(segs(t), editMs(a!.editEndMs + 100))).toMatchObject({ segmentId: 's2' });
  });

  it('jamais sur le premier passage, ni après un vide ; jamais plus longue qu’un des deux passages', () => {
    const d = threeSegments();
    const first = d.segments[0]!.id;
    expect(
      code(() =>
        applyOperation(d, {
          type: 'setSegmentStyle',
          segmentId: first,
          transitionIn: crossfade(500),
        }),
      ),
    ).toBe('VALIDATION_FAILED');
    const lifted = applyOperation(d, { type: 'liftDelete', segmentId: 's2', gapId: 'g' }).doc;
    expect(
      code(() =>
        applyOperation(lifted, {
          type: 'setSegmentStyle',
          segmentId: 's3',
          transitionIn: crossfade(500),
        }),
      ),
    ).toBe('VALIDATION_FAILED');
    // 7,8 s puis 2 s maximum : une transition de 2 s sur un passage d'1,9 s est refusée.
    const short = applyOperation(d, {
      type: 'trimSegment',
      segmentId: 's2',
      srcEndMs: 119_900,
    }).doc;
    expect(
      code(() =>
        applyOperation(short, {
          type: 'setSegmentStyle',
          segmentId: 's2',
          transitionIn: crossfade(2_000),
        }),
      ),
    ).toBe('INVARIANT_VIOLATED');
  });

  it('un passage ne peut pas être entièrement couvert par ses transitions d’entrée et de sortie', () => {
    const d = applyOperation(threeSegments(), {
      type: 'trimSegment',
      segmentId: 's2',
      srcEndMs: 121_000,
    }).doc;
    const withIn = applyOperation(d, {
      type: 'setSegmentStyle',
      segmentId: 's2',
      transitionIn: crossfade(1_500),
    }).doc;
    expect(
      code(() =>
        applyOperation(withIn, {
          type: 'setSegmentStyle',
          segmentId: 's3',
          transitionIn: crossfade(1_600),
        }),
      ),
    ).toBe('INVARIANT_VIOLATED');
  });

  it('couper un passage : la transition reste sur la première moitié', () => {
    const d = applyOperation(threeSegments(), {
      type: 'setSegmentStyle',
      segmentId: 's2',
      transitionIn: crossfade(400),
    }).doc;
    const cut = applyOperation(d, {
      type: 'splitSegment',
      segmentId: 's2',
      atSrcMs: 122_000,
      newId: 's2b',
    }).doc;
    const ids = cut.segments.map((s) => [
      s.id,
      s.kind !== 'gap' ? s.transitionIn?.durMs : undefined,
    ]);
    expect(ids).toEqual([
      [d.segments[0]!.id, undefined],
      ['s2', 400],
      ['s2b', undefined],
      ['s3', undefined],
    ]);
  });

  it('déplacer en tête ou supprimer sans décalage : la transition devenue orpheline disparaît', () => {
    const d = applyOperation(threeSegments(), {
      type: 'setSegmentStyle',
      segmentId: 's3',
      transitionIn: crossfade(600),
    }).doc;
    const moved = applyOperation(d, { type: 'moveSegment', segmentId: 's3', toIndex: 0 }).doc;
    expect(moved.segments[0]).toMatchObject({ id: 's3' });
    expect(moved.segments.some((s) => s.kind !== 'gap' && s.transitionIn)).toBe(false);
    expect(moved.schemaVersion).toBe(2);

    // Le vide qui remplace s2 suit le passage précédent : la transition de s3 (après un vide)
    // disparaît ; le vide reprend la durée de s2 moins sa propre transition d'entrée.
    const both = applyOperation(d, {
      type: 'setSegmentStyle',
      segmentId: 's2',
      transitionIn: crossfade(300),
    }).doc;
    const lifted = applyOperation(both, { type: 'liftDelete', segmentId: 's2', gapId: 'g' }).doc;
    const gap = lifted.segments.find((s) => s.id === 'g')!;
    expect(gap).toMatchObject({ kind: 'gap', editDurMs: 7_800 - 300 });
    expect(lifted.segments.find((s) => s.id === 's3')).not.toHaveProperty('transitionIn');
    expect(checkInvariants(lifted)).toEqual([]);
  });

  it('arrêt sur image dans un passage à transition : l’arrêt et la suite sans transition, couleur reprise', () => {
    const d = applyOperation(threeSegments(), {
      type: 'setSegmentStyle',
      segmentId: 's2',
      transitionIn: crossfade(300),
      color: { ...NEUTRAL_COLOR, saturation: 1.4 },
    }).doc;
    const frozen = applyOperation(d, {
      type: 'insertFreeze',
      segmentId: 's2',
      atSrcMs: 121_000,
      freezeId: 'f',
      newId: 's2b',
      editDurMs: 1_000,
    }).doc;
    const [, before, freeze, after] = frozen.segments;
    expect(before).toMatchObject({ id: 's2', transitionIn: crossfade(300) });
    expect(freeze).toMatchObject({ id: 'f', color: { saturation: 1.4 } });
    expect(freeze).not.toHaveProperty('transitionIn');
    expect(after).not.toHaveProperty('transitionIn');
  });
});

describe('couleur', () => {
  it('clip entier puis passage : réglages, retrait, retour à la version 2', () => {
    const d = threeSegments();
    const warm = { ...NEUTRAL_COLOR, temperature: 0.4 };
    const c = roundTrip(d, { type: 'setColor', color: warm });
    expect(c.color).toEqual(warm);
    expect(c.schemaVersion).toBe(3);
    const both = applyOperation(c, {
      type: 'setSegmentStyle',
      segmentId: 's2',
      color: { ...NEUTRAL_COLOR, brightness: -0.2 },
    }).doc;
    const cleared = applyBatch(both, [
      { type: 'setColor', color: null },
      { type: 'setSegmentStyle', segmentId: 's2', color: null },
    ]).doc;
    expect(fp(cleared)).toBe(fp(d));
  });

  it('valeurs hors bornes : refus', () => {
    expect(
      code(() =>
        applyOperation(threeSegments(), {
          type: 'setColor',
          color: { ...NEUTRAL_COLOR, contrast: 3 },
        }),
      ),
    ).toBe('VALIDATION_FAILED');
  });
});

describe('vidéos importées en calques', () => {
  const video: VideoOverlay = {
    id: 'v1',
    assetId: 'a'.repeat(64),
    timing: { anchor: 'edit', from: 'start', offsetMs: 1_000, durMs: 4_000 },
    srcInMs: 2_000,
    frame: { x: 0.05, y: 0.05, w: 0.4, h: 0.3 },
    opacity: 1,
    z: 5,
    gainDb: -6,
    muted: false,
  };

  it('ajout puis retrait : collection absente quand elle est vide, document v2 retrouvé', () => {
    const d = threeSegments();
    const withVideo = roundTrip(d, {
      type: 'setEntity',
      collection: 'video',
      entity: { ...video },
    });
    expect(withVideo.videos).toEqual([video]);
    expect(withVideo.schemaVersion).toBe(3);
    const removed = applyOperation(withVideo, {
      type: 'removeEntity',
      collection: 'video',
      id: 'v1',
    }).doc;
    expect(fp(removed)).toBe(fp(d));
  });

  it('vidéo invalide (sans son réglé, identifiant de média faux) : refus', () => {
    const d = threeSegments();
    expect(
      code(() =>
        applyOperation(d, {
          type: 'setEntity',
          collection: 'video',
          entity: { ...video, assetId: 'x' },
        }),
      ),
    ).toBe('VALIDATION_FAILED');
    const partial: Record<string, unknown> = { ...video };
    delete partial['muted'];
    expect(
      code(() => applyOperation(d, { type: 'setEntity', collection: 'video', entity: partial })),
    ).toBe('VALIDATION_FAILED');
  });
});

describe('projection v1 (interface de l’étape 6)', () => {
  it('impossible dès qu’une extension v3 est utilisée', () => {
    const d = threeSegments();
    expect(projectToV1(d)).not.toBeNull();
    const v3 = applyOperation(d, { type: 'setSegmentStyle', segmentId: 's2', speed: 1.5 }).doc;
    expect(projectToV1(v3)).toBeNull();
  });
});
