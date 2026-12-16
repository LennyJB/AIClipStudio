/**
 * Rendu des extensions v3 du document (PR C3), FFmpeg réel. Même fixture que le moteur
 * multi-segments : numéro d'image source en code-barres, bip de 1 kHz à chaque seconde.
 *  - vitesse : images source avancées de `vitesse` par image de sortie ; bips rapprochés ;
 *  - transitions : clip raccourci du chevauchement, images exactes avant et après, mélange au
 *    milieu ; son continu ;
 *  - couleur : image plus claire ou plus chaude, seulement sur le passage concerné ;
 *  - image exacte = image de l'export au même instant (vitesse, couleur, PENDANT une transition).
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  checkInvariants,
  ClipProjectV2Schema,
  displayCaptions,
  migrateV1ToV2,
  projectFromProposal,
  requiredSchemaVersion,
  segmentsV2,
  totalEditDuration,
  type ClipProjectV2,
  type SegmentV2,
} from '@acs/timeline';
import { FFMPEG, FFPROBE, ffmpegAvailable } from '../../../tests/helpers/media-fixtures';
import {
  audioSamples,
  beepOnsetsMs,
  createEditVideo,
  decodeEditFrames,
  EDIT_TONES,
  frameAt,
  toneLevelAt,
} from '../../../tests/helpers/render-fixtures';
import { allowedAudio, EMPTY_AUDIO_STATE, type ExportAudioState } from './audio';
import { buildFramePlan, buildRenderPlanV2, type RenderPlan, type RenderPlanV2Input } from './plan';
import type { PresetConfig } from './presets';
import { checkOutput, runFrame, runRender } from './run';

const enabled = ffmpegAvailable();
const FONTS = fileURLToPath(new URL('../../../assets/fonts', import.meta.url));
const FAST: PresetConfig = { finalCrf: 23, x264Preset: 'ultrafast', previewHeight: 960 };
/** Premier plan de la disposition « fond flouté » en aperçu 540×960 (source 16:9). */
const FG = { w: 540, h: 304, y: 328 };
const MIC: ExportAudioState = {
  ...EMPTY_AUDIO_STATE,
  micComposition: { creatorVoice: 'present', otherVoices: 'absent' },
};

let dir: string;
let video: string;
/** Vidéo importée (bibliothèque) : bleue pendant 1 s puis rouge, son à 2 kHz. */
let layer: string;
const LAYER_ID = 'd'.repeat(64);
const LAYER_FILE = `asset-${LAYER_ID}.mp4`;
const LAYER_TONE = 2000;
/** Médias copiés dans chaque dossier de travail (comme `stageForRender`). */
let staged: string[] = [];

function doc(segments: SegmentV2[], color?: ClipProjectV2['color']): ClipProjectV2 {
  const v1 = projectFromProposal({
    proposal: {
      id: 'p1',
      runId: 'run',
      recordingId: 'rec',
      momentId: null,
      srcStartMs: 1000,
      srcEndMs: 9000,
      punchlineMs: 5000,
      setupStartMs: 1000,
      reactionEndMs: 9000,
      editingMode: null,
    },
    source: {
      fingerprint: 'fp',
      durationMs: 20_000,
      width: 320,
      height: 180,
      fps: 30,
      container: 'matroska',
      integrityManifestId: 'man',
    },
    framing: null,
    words: [],
    audio: { tracks: [{ audioIndex: 0, role: 'mic' }], captionRoles: ['mic'] },
    defaults: { mode: 'fidele', minMs: 1000, maxMs: 80_000 },
    makeId: (k, i) => `${k}-${i}`,
  }).project;
  const base = migrateV1ToV2(v1, { manifestWindow: { srcStartMs: 0, srcEndMs: 20_000 } });
  const draft = {
    ...base,
    segments,
    ...(color ? { color } : {}),
    captions: { ...base.captions, enabled: false },
    audio: { ...base.audio, loudnorm: { ...base.audio.loudnorm, enabled: false } },
  };
  const d = ClipProjectV2Schema.parse({ ...draft, schemaVersion: requiredSchemaVersion(draft) });
  expect(checkInvariants(d)).toEqual([]);
  return d;
}

function input(d: ClipProjectV2): RenderPlanV2Input {
  return {
    project: d,
    revision: 1,
    kind: 'preview',
    presetConfig: FAST,
    source: { width: 320, height: 180, fps: 30 },
    audio: allowedAudio([{ audioIndex: 0, role: 'mic' }], MIC),
    captions: displayCaptions(segmentsV2(d.segments), d.captions.items, d.captions.corrections, {
      roles: [],
      pseudonymize: (t) => ({ text: t, replacements: 0 }),
    }),
    probeBytes: 5_000_000,
  };
}

let n = 0;
async function render(pl: RenderPlan) {
  n++;
  const work = path.join(dir, `travail ${n}`);
  mkdirSync(work, { recursive: true });
  const out = path.join(work, 'clip.mp4.part');
  for (const f of staged)
    copyFileSync(
      f,
      path.join(work, path.basename(f) === 'layer.mp4' ? LAYER_FILE : path.basename(f)),
    );
  await runRender({
    ffmpegPath: FFMPEG,
    plan: pl,
    sourcePath: video,
    outputPath: out,
    workDir: work,
    fontsDir: FONTS,
  });
  await checkOutput(FFPROBE, out, pl);
  return out;
}

async function exactFrame(inp: RenderPlanV2Input, at: number) {
  const work = path.join(dir, `exacte ${++n}`);
  mkdirSync(work, { recursive: true });
  const jpg = path.join(work, 'image.jpg');
  for (const f of staged)
    copyFileSync(
      f,
      path.join(work, path.basename(f) === 'layer.mp4' ? LAYER_FILE : path.basename(f)),
    );
  const frame = buildFramePlan(inp, at);
  await runFrame({
    ffmpegPath: FFMPEG,
    frame,
    sourcePath: video,
    outputPath: jpg,
    workDir: work,
    fontsDir: FONTS,
  });
  return { jpg, frame };
}

/** Part des points nettement différents entre deux images (compression comprise). */
function differ(a: ReturnType<typeof frameAt>, b: ReturnType<typeof frameAt>) {
  let d = 0;
  let c = 0;
  for (let y = 0; y < a.height; y += 2)
    for (let x = 0; x < a.width; x += 2) {
      const pa = a.rgb(x, y);
      const pb = b.rgb(x, y);
      if (Math.max(...pa.map((v, k) => Math.abs(v - pb[k]!))) > 60) d++;
      c++;
    }
  return d / c;
}

/** Luminance moyenne du fond gris (sous le code-barres, au-dessus des éclairs). */
function meanFg(f: ReturnType<typeof frameAt>) {
  let s = 0;
  let k = 0;
  for (let y = FG.y + 60; y < FG.y + 150; y += 3)
    for (let x = 20; x < 520; x += 5) {
      const [r, g, b] = f.rgb(x, y);
      s += (r + g + b) / 3;
      k++;
    }
  return s / k;
}
const rgbMean = (f: ReturnType<typeof frameAt>) => {
  const acc = [0, 0, 0];
  let k = 0;
  for (let y = FG.y + 60; y < FG.y + 150; y += 3)
    for (let x = 20; x < 520; x += 5) {
      f.rgb(x, y).forEach((v, c) => (acc[c]! += v));
      k++;
    }
  return acc.map((v) => v / k);
};

const src = (id: string, a: number, b: number, extra: Partial<SegmentV2> = {}): SegmentV2 =>
  ({ id, kind: 'source', srcStartMs: a, srcEndMs: b, speed: 1, ...extra }) as SegmentV2;

describe.skipIf(!enabled)('rendu des extensions v3 (FFmpeg réel)', () => {
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'acs rendu v3 été-'));
    video = createEditVideo(dir);
    layer = path.join(dir, 'layer.mp4');
    execFileSync(FFMPEG, [
      ...['-v', 'error', '-nostdin', '-y'],
      ...['-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=30:d=1'],
      ...['-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=30:d=3'],
      ...['-f', 'lavfi', '-i', `sine=f=${LAYER_TONE}:sample_rate=48000:d=4`],
      ...['-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0,format=yuv420p[v];[2:a]volume=4[a]'],
      ...['-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '15'],
      ...['-c:a', 'aac', '-movflags', '+faststart', layer],
    ]);
  }, 120_000);

  it('vitesse 2× : une image source sur deux, durée divisée par deux, bips deux fois plus fréquents ; 0,5× : chaque image source doublée', async () => {
    const d = doc([src('a', 2000, 6000, { speed: 2 }), src('b', 8000, 10_000, { speed: 0.5 })]);
    const pl = buildRenderPlanV2(input(d));
    expect(pl.durationMs).toBe(2000 + 4000);
    const out = await render(pl);
    const frames = decodeEditFrames(out, FG).map((f) => f.source);
    const a = frames.slice(0, 60);
    // 2× : 60 images de sortie couvrent 120 images source, pas de 2.
    expect(a[0]).toBe(60);
    for (let m = 1; m < a.length; m++) expect(a[m]! - a[m - 1]!, `image ${m}`).toBe(2);
    // 0,5× : chaque image source apparaît deux fois.
    const b = frames.slice(60, 180);
    expect(b[0]).toBe(240);
    for (let m = 0; m < b.length; m++)
      expect(b[m], `image ${60 + m}`).toBe(240 + Math.floor(m / 2));
    // Son : bips de la source (chaque seconde) toutes les 0,5 s pendant le passage accéléré.
    const beeps = beepOnsetsMs(audioSamples(out), EDIT_TONES.beep).filter((t) => t < 1950);
    expect(beeps.length).toBe(4);
    for (let k = 1; k < beeps.length; k++)
      expect(Math.abs(beeps[k]! - beeps[k - 1]! - 500)).toBeLessThan(40);
  }, 180_000);

  it('fondu enchaîné de 500 ms : clip raccourci, images exactes avant et après, mélange au milieu, son continu', async () => {
    const d = doc([
      src('a', 1000, 4000),
      src('b', 10_000, 13_000, { transitionIn: { kind: 'crossfade', durMs: 500 } }),
    ]);
    expect(totalEditDuration(segmentsV2(d.segments))).toBe(5500);
    const pl = buildRenderPlanV2(input(d));
    const out = await render(pl);
    const frames = decodeEditFrames(out, FG).map((f) => f.source);
    expect(frames).toHaveLength(165);
    // Avant le chevauchement (images 0..74) : passage a ; après (images 90..164) : passage b.
    for (let m = 0; m < 75; m++) expect(frames[m], `image ${m}`).toBe(30 + m);
    for (let m = 90; m < 165; m++) expect(frames[m], `image ${m}`).toBe(300 + (m - 75));
    // Milieu du chevauchement : ni a ni b lisible seul (mélange).
    const mid = frameAt(out, 2.75);
    const pa = frameAt(out, 2.45);
    const pb = frameAt(out, 3.05);
    expect(differ(mid, pa)).toBeGreaterThan(0.002);
    expect(differ(mid, pb)).toBeGreaterThan(0.002);
    // Son : la tonalité continue ne s'interrompt jamais pendant la transition.
    const samples = audioSamples(out);
    for (let t = 2400; t < 3100; t += 50) {
      expect(toneLevelAt(samples, EDIT_TONES.bed, t, 50), `${t} ms`).toBeGreaterThan(0.05);
    }
  }, 180_000);

  it('fondu au noir : image sombre au milieu de la transition', async () => {
    const d = doc([
      src('a', 1000, 4000),
      src('b', 10_000, 13_000, { transitionIn: { kind: 'fade_black', durMs: 600 } }),
    ]);
    const out = await render(buildRenderPlanV2(input(d)));
    expect(meanFg(frameAt(out, 2.7))).toBeLessThan(meanFg(frameAt(out, 1.0)) * 0.5);
  }, 180_000);

  it('couleur : passage éclairci et réchauffé, l’autre intact ; couleur du clip remplacée par celle du passage', async () => {
    const plain = await render(
      buildRenderPlanV2(input(doc([src('a', 1000, 4000), src('b', 5000, 8000)]))),
    );
    const warm = { brightness: 0.2, contrast: 1, saturation: 1, temperature: 0.8 };
    const styled = await render(
      buildRenderPlanV2(
        input(
          doc(
            [
              src('a', 1000, 4000),
              src('b', 5000, 8000, {
                color: { brightness: 0, contrast: 1, saturation: 1, temperature: 0 },
              }),
            ],
            warm,
          ),
        ),
      ),
    );
    const [r0, , b0] = rgbMean(frameAt(plain, 0.5));
    const [r1, , b1] = rgbMean(frameAt(styled, 0.5));
    expect(meanFg(frameAt(styled, 0.5))).toBeGreaterThan(meanFg(frameAt(plain, 0.5)) + 20);
    expect(r1! - b1!).toBeGreaterThan(r0! - b0! + 5);
    // Passage b : couleur propre neutre ⇒ identique au rendu sans réglage.
    expect(Math.abs(meanFg(frameAt(styled, 4.5)) - meanFg(frameAt(plain, 4.5)))).toBeLessThan(4);
  }, 240_000);

  it('image exacte = image de l’export (vitesse, couleur, pendant une transition)', async () => {
    const d = doc([
      src('a', 2000, 6000, { speed: 2 }),
      src('b', 10_000, 14_000, {
        transitionIn: { kind: 'crossfade', durMs: 600 },
        color: { brightness: 0.15, contrast: 1.1, saturation: 1, temperature: -0.5 },
      }),
    ]);
    const inp = input(d);
    const out = await render(buildRenderPlanV2(inp));
    // Passage accéléré (1,0 s), pendant la transition (1,7 s), passage coloré (3,5 s).
    for (const at of [1000, 1700, 3500]) {
      const { jpg, frame } = await exactFrame(inp, at);
      if (at === 1700) expect(frame.secondInput).toBeDefined();
      expect(
        differ(frameAt(jpg, 0), frameAt(out, frame.frameTimeMs / 1000)),
        `${at} ms`,
      ).toBeLessThan(0.002);
    }
  }, 240_000);

  it('vidéo en calque : départ à l’instant demandé, image et son sur sa plage seulement ; muette : aucun son ; image exacte identique', async () => {
    staged = [layer];
    const withVideo = (muted: boolean) => {
      const base = doc([src('a', 1000, 7000)]);
      const draft = {
        ...base,
        videos: [
          {
            id: 'v',
            assetId: LAYER_ID,
            timing: {
              anchor: 'edit' as const,
              from: 'start' as const,
              offsetMs: 1000,
              durMs: 2000,
            },
            srcInMs: 500,
            frame: { x: 0.25, y: 0.25, w: 0.5, h: 0.25 },
            opacity: 1,
            z: 1,
            gainDb: 0,
            muted,
          },
        ],
      };
      return ClipProjectV2Schema.parse({ ...draft, schemaVersion: requiredSchemaVersion(draft) });
    };
    const withAsset = (d: ClipProjectV2): RenderPlanV2Input => ({
      ...input(d),
      assets: {
        [LAYER_ID]: {
          kind: 'video',
          file: LAYER_FILE,
          sha256: LAYER_ID,
          durationMs: 4000,
          hasAudio: true,
        },
      },
    });
    const inp = withAsset(withVideo(false));
    const out = await render(buildRenderPlanV2(inp));
    // Centre du cadre du calque (aperçu 540×960) : bleu à 1,2 s (vidéo à 0,7 s), rouge à 2,2 s
    // (vidéo à 1,7 s), absent à 3,5 s (après sa plage).
    const at = (t: number) => frameAt(out, t).rgb(270, 360);
    const [r1, , b1] = at(1.2);
    expect(b1).toBeGreaterThan(150);
    expect(r1).toBeLessThan(80);
    const [r2, , b2] = at(2.2);
    expect(r2).toBeGreaterThan(150);
    expect(b2).toBeLessThan(80);
    const [r3, , b3] = at(3.5);
    expect(Math.max(r3, b3)).toBeLessThan(120);
    // Son de la vidéo : présent sur sa plage seulement.
    const samples = audioSamples(out);
    expect(toneLevelAt(samples, LAYER_TONE, 1300, 1500)).toBeGreaterThan(0.05);
    expect(toneLevelAt(samples, LAYER_TONE, 3300, 1500)).toBeLessThan(0.005);
    expect(toneLevelAt(samples, LAYER_TONE, 100, 700)).toBeLessThan(0.005);
    // Muette : image identique, aucun son de la vidéo.
    const silent = await render(buildRenderPlanV2(withAsset(withVideo(true))));
    expect(toneLevelAt(audioSamples(silent), LAYER_TONE, 1300, 1500)).toBeLessThan(0.005);
    // Image exacte = export, avec la vidéo visible.
    for (const t of [1200, 2200]) {
      const { jpg, frame } = await exactFrame(inp, t);
      expect(frame.videos).toHaveLength(1);
      expect(
        differ(frameAt(jpg, 0), frameAt(out, frame.frameTimeMs / 1000)),
        `${t} ms`,
      ).toBeLessThan(0.002);
    }
    staged = [];
  }, 240_000);
});
