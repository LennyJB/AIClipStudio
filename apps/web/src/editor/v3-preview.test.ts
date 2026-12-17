/**
 * Aperçu des extensions v3 (PR C4) : matrice de couleur, compositeur (couleur avant les aplats,
 * transitions, vidéos en calques empilées avec les images), double tampon (segment entrant,
 * vitesse), plan audio (vitesse, fondus enchaînés) et gestes de l'éditeur (validés par le
 * réducteur partagé).
 */
import { describe, expect, it } from 'vitest';
import {
  applyBatch,
  NEUTRAL_COLOR,
  sceneAt,
  type ClipProjectV2,
  type EditMs,
  type SegmentV2,
  type VideoOverlayPlacement,
} from '@acs/timeline';
import { fixtureV2 } from '../../../../packages/timeline/src/v2/test-fixtures';
import {
  addVideoOverlay,
  GestureError,
  setClipColor,
  setSegmentColor,
  setSpeed,
  setTransition,
} from './actions';
import { planAudio } from './player/audio-plan';
import { VideoSync, type VideoLike } from './player/clock';
import { colorFilterId, colorMatrix, documentColors } from './player/color';
import { Compositor, overlayStack, type CanvasLike } from './player/compositor';

let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const src = (id: string, a: number, b: number, extra: Partial<SegmentV2> = {}): SegmentV2 =>
  ({ id, kind: 'source', srcStartMs: a, srcEndMs: b, speed: 1, ...extra }) as SegmentV2;
const withSegments = (segments: SegmentV2[], extra: Partial<ClipProjectV2> = {}) =>
  ({ ...fixtureV2(), segments, ...extra }) as ClipProjectV2;
const O = {
  src: { width: 1920, height: 1080 },
  out: { width: 540, height: 960 },
  allowedAudioIndexes: [1],
  allowedCaptionRoles: ['mic' as const],
};
const WARM = { brightness: 0.1, contrast: 1.2, saturation: 1.1, temperature: 0.5 };

/** Applique un geste avec le réducteur partagé (rejet ⇒ exception). */
const apply = (d: ClipProjectV2, g: { ops: unknown[] }) => applyBatch(d, g.ops).doc;

describe('couleur : réglage → matrice de couleur', () => {
  it('réglage neutre : matrice identité', () => {
    expect(colorMatrix(NEUTRAL_COLOR)).toEqual([
      1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0,
    ]);
  });

  it('luminosité : décalage égal sur les trois canaux ; contraste autour de ½', () => {
    const m = colorMatrix({ ...NEUTRAL_COLOR, brightness: 0.2 });
    expect([m[4], m[9], m[14]]).toEqual([0.2, 0.2, 0.2]);
    const c = colorMatrix({ ...NEUTRAL_COLOR, contrast: 1.5 });
    // Gris moyen (½, ½, ½) inchangé par le contraste.
    const r = c[0]! * 0.5 + c[1]! * 0.5 + c[2]! * 0.5 + c[4]!;
    expect(r).toBeCloseTo(0.5, 5);
  });

  it('saturation 0 : les trois canaux donnent la luma (noir et blanc)', () => {
    const m = colorMatrix({ ...NEUTRAL_COLOR, saturation: 0 });
    expect(m.slice(0, 3)).toEqual(m.slice(5, 8));
    expect(m.slice(0, 3)).toEqual(m.slice(10, 13));
    expect(m[0]! + m[1]! + m[2]!).toBeCloseTo(1, 5);
  });

  it('température : plus chaud = rouges +, bleus − ; plus froid : l’inverse', () => {
    const w = colorMatrix({ ...NEUTRAL_COLOR, temperature: 1 });
    expect(w[4]).toBeGreaterThan(0);
    expect(w[14]).toBeLessThan(0);
    expect(w[9]).toBe(0);
    const c = colorMatrix({ ...NEUTRAL_COLOR, temperature: -1 });
    expect(c[4]).toBe(-w[4]!);
  });

  it('identifiants de filtre : valides, distincts, réglages dédoublonnés', () => {
    const a = colorFilterId(WARM);
    const b = colorFilterId({ ...WARM, temperature: -0.5 });
    expect(a).toMatch(/^[a-z][\w-]*$/u);
    expect(b).toMatch(/^[a-z][\w-]*$/u);
    expect(a).not.toBe(b);
    const d = withSegments(
      [src('a', 110_000, 115_000, { color: WARM }), src('b', 120_000, 125_000)],
      { color: WARM },
    );
    expect(documentColors(d)).toEqual([WARM]);
  });
});

/** Canvas simulé : enregistre les appels ET les propriétés posées (alpha, filtre). */
function recorder() {
  const calls: { canvas: string; op: string; args: unknown[]; alpha: number; filter: string }[] =
    [];
  const make = (name: string, w: number, h: number): CanvasLike => {
    const state = { globalAlpha: 1, filter: 'none' };
    const stack: (typeof state)[] = [];
    const ctx = new Proxy(
      {},
      {
        get: (_t, op: string) => {
          if (op === 'save') return () => stack.push({ ...state });
          if (op === 'restore') return () => Object.assign(state, stack.pop() ?? {});
          if (op === 'measureText') return () => ({ width: 10 });
          if (op in state) return state[op as keyof typeof state];
          return (...args: unknown[]) =>
            calls.push({ canvas: name, op, args, alpha: state.globalAlpha, filter: state.filter });
        },
        set: (_t, op: string, v) => {
          if (op in state) (state as Record<string, unknown>)[op] = v;
          return true;
        },
      },
    ) as unknown as CanvasRenderingContext2D;
    return { width: w, height: h, getContext: () => ctx };
  };
  const names = ['source', 'work', 'tmp', 'source2', 'work2'];
  let k = 0;
  const out = make('out', 540, 960);
  const comp = new Compositor(out, (w, h) => make(names[k++] ?? `x${k}`, w, h));
  return { calls, comp };
}

const frame = (d: ClipProjectV2, t: number) => ({
  scene: sceneAt(d, t as EditMs, O),
  video: { id: 'A' } as unknown as CanvasImageSource,
  videoSize: { width: 960, height: 540 },
  src: O.src,
  captions: [],
  overlays: [],
  globalStyle: d.captions.style,
  facecamZoom: 1,
  colorFilter: (c: typeof WARM) => `url(#${colorFilterId(c)})`,
});

describe('compositeur v3', () => {
  it('couleur appliquée à l’image source AVANT les aplats (un aplat reste noir)', () => {
    const d = withSegments([src('a', 110_000, 115_000)], { color: WARM });
    const { calls, comp } = recorder();
    comp.render(frame(d, 1000));
    const video = calls.find((c) => c.canvas === 'source' && c.op === 'drawImage')!;
    expect(video.filter).toBe(`url(#${colorFilterId(WARM)})`);
    const masks = calls.filter((c) => c.canvas === 'source' && c.op === 'fillRect');
    expect(masks.length).toBeGreaterThan(0);
    expect(masks.every((m) => m.filter === 'none')).toBe(true);
  });

  it('sans couleur : aucun filtre', () => {
    const d = withSegments([src('a', 110_000, 115_000)]);
    const { calls, comp } = recorder();
    comp.render(frame(d, 1000));
    expect(calls.find((c) => c.canvas === 'source' && c.op === 'drawImage')!.filter).toBe('none');
  });

  const trans = (kind: 'crossfade' | 'fade_black' | 'slide_left' | 'slide_up') =>
    withSegments([
      src('a', 110_000, 115_000),
      src('b', 120_000, 125_000, { transitionIn: { kind, durMs: 500 } }),
    ]);
  const incoming = {
    video: { id: 'B' } as unknown as CanvasImageSource,
    videoSize: { width: 960, height: 540 },
  };

  it('fondu enchaîné : segment entrant composé à part puis posé avec l’alpha de la progression', () => {
    const { calls, comp } = recorder();
    comp.render({ ...frame(trans('crossfade'), 4_625), incoming });
    // Segment entrant : sa propre image source, ses aplats, sa disposition.
    expect(calls.some((c) => c.canvas === 'source2' && c.op === 'drawImage')).toBe(true);
    expect(calls.some((c) => c.canvas === 'work2' && c.op === 'drawImage')).toBe(true);
    const blend = calls.find(
      (c) => c.canvas === 'work' && c.op === 'drawImage' && c.args[0] !== undefined && c.alpha < 1,
    )!;
    expect(blend.alpha).toBeCloseTo(0.25, 5);
  });

  it('fondu au noir : sortant assombri (1re moitié), entrant qui sort du noir (2de moitié)', () => {
    const first = recorder();
    first.comp.render({ ...frame(trans('fade_black'), 4_600), incoming });
    const black1 = first.calls.filter((c) => c.canvas === 'work' && c.op === 'fillRect').at(-1)!;
    expect(black1.alpha).toBeCloseTo(0.4, 5);
    const second = recorder();
    second.comp.render({ ...frame(trans('fade_black'), 4_900), incoming });
    const black2 = second.calls.filter((c) => c.canvas === 'work' && c.op === 'fillRect').at(-1)!;
    expect(black2.alpha).toBeCloseTo(0.4, 5);
  });

  it('glissement vers la gauche : sortant décalé de −W·p, entrant arrivant de la droite', () => {
    const { calls, comp } = recorder();
    comp.render({ ...frame(trans('slide_left'), 4_750), incoming });
    const draws = calls.filter((c) => c.canvas === 'work' && c.op === 'drawImage').slice(-2);
    expect(draws[0]!.args.slice(1)).toEqual([-270, -0]);
    expect(draws[1]!.args.slice(1)).toEqual([270, 0]);
  });

  it('segment entrant pas encore prêt : sortant seul (aucun mélange)', () => {
    const { calls, comp } = recorder();
    comp.render({ ...frame(trans('crossfade'), 4_625), incoming: null });
    expect(calls.some((c) => c.canvas === 'source2' || c.canvas === 'work2')).toBe(false);
  });

  const vid = (over: Partial<VideoOverlayPlacement>): VideoOverlayPlacement => ({
    id: 'v1',
    assetId: 'a1',
    startMs: 0,
    endMs: 3000,
    videoStartMs: 0,
    frame: { x: 0.1, y: 0.1, w: 0.5, h: 0.3 },
    opacity: 0.5,
    z: 2,
    gainDb: 0,
    muted: false,
    ...over,
  });

  it('vidéos en calques : empilées avec les images (z, puis identifiant), opacité appliquée', () => {
    const img = {
      id: 'i1',
      assetId: 'img',
      kind: 'image' as const,
      startMs: 0,
      endMs: 3000,
      frame: { x: 0, y: 0, w: 0.2, h: 0.2 },
      opacity: 1,
      z: 3,
    };
    const stack = overlayStack(
      [{ placement: img, image: null }],
      [{ placement: vid({}), video: null }],
    );
    expect(stack.map((s) => s.placement.id)).toEqual(['v1', 'i1']);

    const d = withSegments([src('a', 110_000, 115_000)]);
    const { calls, comp } = recorder();
    comp.render({
      ...frame(d, 1000),
      videos: [{ placement: vid({}), video: { id: 'V' } as unknown as CanvasImageSource }],
    });
    const draw = calls.find((c) => c.canvas === 'out' && c.op === 'drawImage' && c.alpha === 0.5)!;
    expect(draw.args.slice(1)).toEqual([54, 96, 270, 288]);
  });

  it('vidéo manquante : dessinée comme manquante, jamais omise ; hors plage : rien', () => {
    const d = withSegments([src('a', 110_000, 115_000)]);
    const { calls, comp } = recorder();
    comp.render({ ...frame(d, 1000), videos: [{ placement: vid({}), video: null }] });
    expect(calls.some((c) => c.op === 'fillText' && c.args[0] === 'Média manquant')).toBe(true);
    const later = recorder();
    later.comp.render({
      ...frame(d, 3500),
      videos: [{ placement: vid({}), video: null }],
    });
    expect(later.calls.some((c) => c.op === 'fillText')).toBe(false);
  });
});

/** Média simulé. */
class FakeVideo implements VideoLike {
  currentTime = 0;
  paused = true;
  playbackRate = 1;
  seeks = 0;
  play() {
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
}
function tracked() {
  const v = new FakeVideo();
  return new Proxy(v, {
    set(t, k, val) {
      if (k === 'currentTime') t.seeks++;
      (t as unknown as Record<string | symbol, unknown>)[k] = val;
      return true;
    },
  });
}

describe('double tampon v3 : segment entrant et vitesse', () => {
  it('pendant la transition, la réserve joue le segment entrant ; elle devient active sans recherche', () => {
    const a = tracked();
    const b = tracked();
    const s = new VideoSync([a, b]);
    s.update({ segment: 0, target: 4.5, frozen: false, playing: true, next: 10 });
    expect(a.paused).toBe(false);
    s.update({
      segment: 0,
      target: 4.6,
      frozen: false,
      playing: true,
      next: 10,
      incoming: { target: 10.1, frozen: false, rate: 1 },
    });
    expect(b.currentTime).toBe(10.1);
    expect(b.paused).toBe(false);
    const seeks = b.seeks;
    b.currentTime = 10.5;
    s.update({ segment: 1, target: 10.52, frozen: false, playing: true, next: null });
    expect(s.current()).toBe(b);
    expect(b.seeks).toBe(seeks + 1); // seulement l'avance simulée ci-dessus
    expect(a.paused).toBe(true);
  });

  it('vitesse : chaque élément est lu à la vitesse de son segment', () => {
    const a = tracked();
    const b = tracked();
    const s = new VideoSync([a, b]);
    s.update({ segment: 0, target: 1, frozen: false, playing: true, next: 5, rate: 2 });
    expect(a.playbackRate).toBe(2);
    s.update({
      segment: 0,
      target: 1,
      frozen: false,
      playing: true,
      next: 5,
      rate: 2,
      incoming: { target: 5, frozen: false, rate: 0.5 },
    });
    expect(b.playbackRate).toBe(0.5);
  });
});

describe('plan audio v3', () => {
  const stems = [{ audioIndex: 1, srcStartMs: 100_000, durationMs: 60_000 }];

  it('vitesse : extrait lu à `rate`, durée en temps montage', () => {
    const d = withSegments([src('a', 110_000, 116_000, { speed: 2 })]);
    const p = planAudio(d, [1], stems);
    expect(p.clips).toEqual([
      expect.objectContaining({ offsetMs: 10_000, durationMs: 3_000, rate: 2, editStartMs: 0 }),
    ]);
    const mid = planAudio(d, [1], stems, 1_000);
    expect(mid.clips[0]).toMatchObject({
      offsetMs: 12_000,
      durationMs: 2_000,
      srcStartMs: 112_000,
    });
  });

  it('transition : les deux sons se chevauchent et se fondent sur toute sa durée', () => {
    const d = withSegments([
      src('a', 110_000, 115_000),
      src('b', 120_000, 125_000, { transitionIn: { kind: 'crossfade', durMs: 500 } }),
      src('c', 130_000, 132_000),
    ]);
    const p = planAudio(d, [1], stems);
    expect(p.clips.map((c) => [c.editStartMs, c.durationMs, c.fadeInMs, c.fadeOutMs])).toEqual([
      [0, 5_000, 0, 500],
      [4_500, 5_000, 500, 8],
      [9_500, 2_000, 8, 0],
    ]);
  });
});

describe('gestes v3 (validés par le réducteur partagé)', () => {
  const base = () =>
    withSegments([src('a', 110_000, 115_000), src('b', 120_000, 125_000)], {
      schemaVersion: 2,
    });

  it('vitesse, transition, couleur du passage et du clip : document v3 valide', () => {
    let d = base();
    d = apply(d, setSpeed(d, 'a', 1.5));
    d = apply(d, setTransition(d, 'b', { kind: 'crossfade', durMs: 400 }));
    d = apply(d, setSegmentColor(d, 'b', WARM));
    d = apply(d, setClipColor(WARM));
    expect(d.schemaVersion).toBe(3);
    expect(d.segments[0]).toMatchObject({ speed: 1.5 });
    expect(d.segments[1]).toMatchObject({
      transitionIn: { kind: 'crossfade', durMs: 400 },
      color: WARM,
    });
    expect(d.color).toEqual(WARM);
    d = apply(d, setTransition(d, 'b', null));
    d = apply(d, setSegmentColor(d, 'b', null));
    d = apply(d, setClipColor(null));
    d = apply(d, setSpeed(d, 'a', 1));
    expect(d.schemaVersion).toBe(2);
  });

  it('refus explicites : premier passage, vide, vitesse d’un arrêt sur image', () => {
    const d = base();
    expect(() => setTransition(d, 'a', { kind: 'crossfade', durMs: 400 })).toThrow(GestureError);
    const g = withSegments([src('a', 110_000, 115_000), { id: 'g', kind: 'gap', editDurMs: 900 }]);
    expect(() => setTransition(g, 'g', { kind: 'crossfade', durMs: 400 })).toThrow(GestureError);
    expect(() => setSegmentColor(g, 'g', WARM)).toThrow(GestureError);
    const f = withSegments([{ id: 'f', kind: 'freeze', srcAtMs: 111_000, editDurMs: 6_000 }]);
    expect(() => setSpeed(f, 'f', 2)).toThrow(GestureError);
  });

  it('vidéo en calque : à la tête de lecture, ≤ 5 s, au rapport de la vidéo, au-dessus', () => {
    const d = base();
    const g = addVideoOverlay(
      d,
      2_000,
      { id: 'a'.repeat(64), kind: 'video', width: 1920, height: 1080, durationMs: 12_000 },
      uuid,
    );
    const out = apply(d, g);
    expect(out.schemaVersion).toBe(3);
    const v = out.videos![0]!;
    expect(v).toMatchObject({
      assetId: 'a'.repeat(64),
      timing: { anchor: 'edit', from: 'start', offsetMs: 2_000, durMs: 5_000 },
      srcInMs: 0,
      opacity: 1,
      muted: false,
      gainDb: 0,
    });
    expect(v.frame.w / v.frame.h).toBeCloseTo(((1920 / 1080) * 1920) / 1080, 2);
    expect(() =>
      addVideoOverlay(
        d,
        0,
        { id: 'img', kind: 'image', width: 10, height: 10, durationMs: null },
        uuid,
      ),
    ).toThrow(GestureError);
  });
});
