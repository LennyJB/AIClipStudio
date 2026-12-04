import { describe, expect, it } from 'vitest';
import { buildProxyArgs, PROXY_PROFILE, proxyEncoderArgs } from './proxy';

const base = {
  ffmpegPath: 'ffmpeg',
  inputPath: '/src/stream.mkv',
  outputPath: '/st/processing/editor/p.mp4',
  allowedDir: '/st/processing/editor',
  windowStartMs: 10_000,
  windowEndMs: 70_000,
  sourceFps: 60,
};
const vf = (args: string[]) => args[args.indexOf('-vf') + 1]!;

describe('vidéo de travail de l’éditeur', () => {
  it('1080p par défaut, cadence de la source (60 i/s), jamais agrandie au-delà de la source', () => {
    expect(PROXY_PROFILE.height).toBe(1080);
    const f = vf(buildProxyArgs(base, '/p.part'));
    expect(f).toContain('fps=60');
    expect(f).toContain("scale=-2:'trunc(min(1080,ih)/2)*2':flags=bicubic");
  });

  it('définition réglable et contrôlée', () => {
    expect(vf(buildProxyArgs({ ...base, height: 720 }, '/p.part'))).toContain(
      "'trunc(min(720,ih)/2)*2'",
    );
    expect(() => buildProxyArgs({ ...base, height: 1081 }, '/p.part')).toThrow(/invalide/);
    expect(() => buildProxyArgs({ ...base, height: 100 }, '/p.part')).toThrow(/invalide/);
  });

  it('NVENC : encodeur GPU, images clés toutes les 0,5 s, sans images B', () => {
    const a = buildProxyArgs(base, '/p.part', 'nvenc');
    expect(a.slice(a.indexOf('-c:v'), a.indexOf('-c:v') + 2)).toEqual(['-c:v', 'h264_nvenc']);
    expect(a[a.indexOf('-g') + 1]).toBe('30');
    expect(a).toContain('-forced-idr');
    expect(a[a.indexOf('-bf') + 1]).toBe('0');
  });

  it('x264 : encodeur processeur inchangé (repli et défaut)', () => {
    expect(proxyEncoderArgs('x264', 30)).toEqual([
      '-c:v',
      'libx264',
      '-preset',
      PROXY_PROFILE.x264Preset,
      '-crf',
      String(PROXY_PROFILE.crf),
      '-g',
      '30',
      '-keyint_min',
      '30',
      '-sc_threshold',
      '0',
    ]);
    expect(buildProxyArgs({ ...base, encoder: 'auto' }, '/p.part')).toContain('libx264');
    expect(buildProxyArgs({ ...base, encoder: 'nvenc' }, '/p.part')).toContain('h264_nvenc');
  });
});
