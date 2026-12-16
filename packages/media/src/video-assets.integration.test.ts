/**
 * FFmpeg réel : vidéos de la bibliothèque (PR C2). Normalisation en MP4 standard, vignette,
 * forme d'onde, et refus explicites (extension trompeuse, son seul, trop longue, illisible).
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { FFMPEG, FFPROBE, ffmpegAvailable } from '../../../tests/helpers/media-fixtures';
import {
  importVideoAsset,
  normalizedSize,
  probeVideo,
  sniffVideoFormat,
  type ImportVideoOptions,
} from './video-assets';

const enabled = ffmpegAvailable();
let dir: string;
let withSound: string;
let silentWebm: string;
let soundOnly: string;

const opts = (input: string, declaredName: string, over: Partial<ImportVideoOptions> = {}) => ({
  ffmpeg: FFMPEG,
  ffprobe: FFPROBE,
  input,
  declaredName,
  workDir: mkdtempSync(path.join(dir, 'out-')),
  ...over,
});

const reason = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as { details?: { reason?: string } }).details?.reason ?? String(e);
  }
  return null;
};

describe.skipIf(!enabled)('bibliothèque : vidéos (FFmpeg réel)', () => {
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'acs-video-assets-'));
    withSound = path.join(dir, 'clip.mov');
    execFileSync(FFMPEG, [
      ...['-v', 'error', '-nostdin', '-y'],
      ...['-f', 'lavfi', '-i', 'testsrc=s=640x360:r=30:d=3'],
      ...['-f', 'lavfi', '-i', 'sine=f=440:d=3'],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', withSound],
    ]);
    silentWebm = path.join(dir, 'muet.webm');
    execFileSync(FFMPEG, [
      ...['-v', 'error', '-nostdin', '-y'],
      ...['-f', 'lavfi', '-i', 'testsrc=s=320x568:r=25:d=2'],
      ...['-c:v', 'libvpx-vp9', '-b:v', '200k', silentWebm],
    ]);
    soundOnly = path.join(dir, 'son.m4a');
    execFileSync(FFMPEG, [
      ...['-v', 'error', '-nostdin', '-y'],
      ...['-f', 'lavfi', '-i', 'sine=f=440:d=2'],
      ...['-c:a', 'aac', soundOnly],
    ]);
  }, 120_000);

  it('MOV avec son : MP4 H.264 + AAC, mêmes dimensions (pas d’agrandissement), vignette, forme d’onde', async () => {
    const progress: number[] = [];
    const n = await importVideoAsset({
      ...opts(withSound, 'clip.mov'),
      onProgress: (p) => progress.push(p),
    });
    expect(n).toMatchObject({ sourceFormat: 'mov', width: 640, height: 360, hasAudio: true });
    expect(n.durationMs).toBeGreaterThan(2_800);
    expect(n.durationMs).toBeLessThan(3_300);
    expect(n.peaks).toHaveLength(120);
    expect(Math.max(...n.peaks!)).toBeGreaterThan(0.05); // sinus FFmpeg : amplitude 1/8
    expect(n.fileSha256).toMatch(/^[0-9a-f]{64}$/u);
    const probe = execFileSync(FFPROBE, [
      ...['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', n.file],
    ])
      .toString()
      .trim()
      .split(/\r?\n/u);
    expect(probe).toEqual(['h264', 'aac']);
    expect(progress.length).toBeGreaterThan(0);
    expect(Math.max(...progress)).toBeLessThanOrEqual(1);
  }, 120_000);

  it('WebM portrait sans son : pas de forme d’onde, dimensions paires conservées', async () => {
    const n = await importVideoAsset(opts(silentWebm, 'muet.webm'));
    expect(n).toMatchObject({
      sourceFormat: 'webm',
      hasAudio: false,
      peaks: null,
      width: 320,
      height: 568,
    });
  }, 120_000);

  it('refus : extension trompeuse, son seul déguisé en vidéo, trop longue, fichier illisible', async () => {
    expect(await reason(importVideoAsset(opts(silentWebm, 'muet.mp4')))).toBe('extension_mismatch');
    const disguised = path.join(dir, 'faux.mp4');
    copyFileSync(soundOnly, disguised);
    expect(await reason(importVideoAsset(opts(disguised, 'faux.mp4')))).toBe('streams');
    expect(
      await reason(
        importVideoAsset({
          ...opts(withSound, 'clip.mov'),
          limits: { maxBytes: 1e9, maxDurationMs: 1_000 },
        }),
      ),
    ).toBe('too_long');
    const junk = path.join(dir, 'casse.mp4');
    writeFileSync(
      junk,
      Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(200)]),
    );
    expect(await reason(importVideoAsset(opts(junk, 'casse.mp4')))).toBe('corrupt');
    const html = path.join(dir, 'page.mp4');
    writeFileSync(html, '<html><script>alert(1)</script></html>');
    expect(await reason(importVideoAsset(opts(html, 'page.mp4')))).toBe('format');
  }, 120_000);

  it('signatures et tailles normalisées', async () => {
    expect(sniffVideoFormat(Buffer.from('\0\0\0\x18ftypqt  0000000000', 'latin1'))).toBe('mov');
    expect(sniffVideoFormat(Buffer.from('\0\0\0\x18ftypisom0000000000', 'latin1'))).toBe('mp4');
    expect(normalizedSize(3840, 2160)).toEqual({ w: 1920, h: 1080 });
    expect(normalizedSize(1080, 1920)).toEqual({ w: 1080, h: 1920 });
    expect(normalizedSize(641, 361)).toEqual({ w: 640, h: 360 });
    const p = await probeVideo(FFPROBE, withSound, 'mov', { maxBytes: 1e9, maxDurationMs: 60_000 });
    expect(p.fps).toBeCloseTo(30, 0);
  });
});
