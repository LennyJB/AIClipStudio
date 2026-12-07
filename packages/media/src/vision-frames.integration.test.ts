/**
 * FFmpeg réel : images pour la reconnaissance d'image (CLIP local). Vérifie ce que le worker
 * Python recevra : par instant, deux vues RGB 224×224 empilées (image entière avec bandes noires,
 * puis son centre), au plus un instant par intervalle, avec son instant source (`showinfo`).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { FFMPEG, ffmpegAvailable } from '../../../tests/helpers/media-fixtures';
import { VISION_FRAME_SIZE, VISION_VIEWS, visionFrameArgs } from './vision-frames';

const enabled = ffmpegAvailable();
let file: string;
const FRAME = VISION_FRAME_SIZE * VISION_FRAME_SIZE * 3 * VISION_VIEWS;

describe.skipIf(!enabled)('images pour la reconnaissance d’image (FFmpeg réel)', () => {
  beforeAll(() => {
    const dir = mkdtempSync(path.join(tmpdir(), 'acs-vision-'));
    file = path.join(dir, 'source-16x9.mkv');
    // 30 s, 16:9, une image clé par seconde ; moitié gauche rouge, moitié droite blanche.
    execFileSync(FFMPEG, [
      ...['-v', 'error', '-nostdin', '-y'],
      ...['-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=10:d=30'],
      ...['-vf', 'drawbox=x=160:y=0:w=160:h=180:color=white:t=fill'],
      ...['-c:v', 'libx264', '-g', '10', '-pix_fmt', 'yuv420p', file],
    ]);
  }, 60_000);

  it('un instant toutes les 10 s : image entière (bandes noires) puis centre, instants croissants ; original intact', () => {
    const before = createHash('sha256').update(readFileSync(file)).digest('hex');
    const r = spawnSync(FFMPEG, visionFrameArgs(file, 10), { maxBuffer: 64 * 1024 * 1024 });
    expect(r.status).toBe(0);
    const out = r.stdout;
    expect(out.length % FRAME).toBe(0);
    const n = out.length / FRAME;
    expect(n).toBe(3);
    const times = [...r.stderr.toString('utf8').matchAll(/showinfo.*?pts_time:\s*([\d.]+)/gu)].map(
      (m) => Number(m[1]),
    );
    expect(times).toHaveLength(n);
    expect(times[0]).toBeCloseTo(0, 1);
    for (let i = 1; i < n; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(10 - 0.01);
    // Vue 1 (lignes 0 à 223) : image entière.
    const px = (x: number, y: number) => {
      const o = (y * VISION_FRAME_SIZE + x) * 3;
      return [out[o]!, out[o + 1]!, out[o + 2]!];
    };
    // 16:9 dans un carré : bandes noires en haut et en bas, image entière (rouge ET blanc).
    expect(px(112, 5)).toEqual([0, 0, 0]);
    const [r1, g1] = px(40, 112);
    expect(r1).toBeGreaterThan(180);
    expect(g1).toBeLessThan(80);
    expect(px(190, 112).every((c) => c > 200)).toBe(true);
    // Vue 2 (lignes 224 à 447) : centre (60 %), réduit lui aussi avec bandes noires ; la
    // frontière rouge / blanc reste au milieu.
    const S = VISION_FRAME_SIZE;
    expect(px(112, S + 5)).toEqual([0, 0, 0]);
    expect(px(40, S + 112)[0]).toBeGreaterThan(180);
    expect(px(40, S + 112)[1]).toBeLessThan(80);
    expect(px(190, S + 112).every((c) => c > 200)).toBe(true);
    expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(before);
  });

  it('intervalle invalide refusé', () => {
    expect(() => visionFrameArgs(file, 0)).toThrow(RangeError);
  });
});
