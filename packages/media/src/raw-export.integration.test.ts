/**
 * Export brut, FFmpeg réel : vidéo copiée (codec et résolution d'origine), une seule piste son
 * mixée, son et image synchronisés (flash et bip au même instant), début sur image clé, original
 * intact. Sources MKV (OBS), MP4 et MPEG-TS (Twitch).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { FFMPEG, FFPROBE, ffmpegAvailable } from '../../../tests/helpers/media-fixtures';
import { probeMedia } from './probe';
import { exportRawClip } from './raw-export';

const enabled = ffmpegAvailable();
let dir: string;
let out: string;
const sources: Record<string, string> = {};
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');

/** Premier instant (s) où une métrique dépasse un seuil. */
function firstAbove(file: string, filter: string, key: string, threshold: number, audio: boolean) {
  const outp = execFileSync(
    FFMPEG,
    [
      '-v',
      'error',
      '-nostdin',
      '-i',
      file,
      audio ? '-vn' : '-an',
      audio ? '-af' : '-vf',
      `${filter},${audio ? 'ametadata' : 'metadata'}=mode=print:key=${key}:file=-`,
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ).split(/\r?\n/u);
  let t: number | null = null;
  for (const line of outp) {
    const p = /pts_time:([\d.]+)/u.exec(line);
    if (p) t = Number(p[1]);
    const v = new RegExp(`${key.replace(/\./gu, '\\.')}=(-?[\\d.]+)`, 'u').exec(line);
    if (v && t !== null && Number(v[1]) > threshold) return t;
  }
  return null;
}

describe.skipIf(!enabled)('export brut (FFmpeg réel)', () => {
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'acs-raw-'));
    out = mkdtempSync(path.join(tmpdir(), 'acs-raw-out-'));
    // 20 s, image clé toutes les 2 s ; flash blanc et bip à 8 s ; deux pistes son (bip / silence).
    const mkv = path.join(dir, 'obs.mkv');
    execFileSync(FFMPEG, [
      '-v',
      'error',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      "color=c=black:s=320x180:r=30:d=20,drawbox=x=0:y=0:w=320:h=180:color=white:t=fill:enable='between(t,8,8.1)'",
      '-f',
      'lavfi',
      '-i',
      "aevalsrc='if(between(t,8,8.1),0.8*sin(2*PI*1000*t),0)':s=48000:d=20",
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=mono:d=20',
      '-map',
      '0',
      '-map',
      '1',
      '-map',
      '2',
      '-c:v',
      'libx264',
      '-g',
      '60',
      '-bf',
      '2',
      '-c:a',
      'aac',
      mkv,
    ]);
    sources['mkv'] = mkv;
    for (const [k, ext] of [
      ['mp4', 'mp4'],
      ['ts', 'ts'],
    ] as const) {
      const f = path.join(dir, `source.${ext}`);
      execFileSync(FFMPEG, [
        '-v',
        'error',
        '-nostdin',
        '-y',
        '-i',
        mkv,
        '-map',
        '0',
        '-c',
        'copy',
        f,
      ]);
      sources[k] = f;
    }
  }, 120_000);

  for (const kind of ['mkv', 'mp4', 'ts'] as const) {
    it(`${kind} : vidéo copiée, une piste mixée, synchronisée, début sur image clé, original intact`, async () => {
      const src = sources[kind]!;
      const before = sha(src);
      const output = path.join(out, `brut-${kind}.mp4`);
      const t0 = Date.now();
      const r = await exportRawClip({
        ffmpegPath: FFMPEG,
        ffprobePath: FFPROBE,
        inputPath: src,
        outputPath: output,
        allowedDir: out,
        startMs: 6500,
        endMs: 12_000,
        audioIndexes: [0, 1],
      }).catch((err: unknown) => {
        // Diagnostic visible dans le journal de la CI (blocage constaté avec FFmpeg 9.1 sous Windows).
        console.error('export brut en échec', kind, Date.now() - t0, 'ms', err);
        throw err;
      });
      console.warn('export brut', kind, Date.now() - t0, 'ms');
      // Copie directe : début ≤ au début demandé (image clé), fin respectée.
      expect(r.actualStartMs).toBeLessThanOrEqual(6500);
      expect(r.actualStartMs).toBeGreaterThanOrEqual(0);
      expect(r.durationMs).toBeGreaterThanOrEqual(5400);
      const info = await probeMedia(FFPROBE, output);
      expect(info.video).toMatchObject({ codec: 'h264', width: 320, height: 180 });
      expect(info.audioTracks).toHaveLength(1);
      expect(info.audioTracks[0]!.codec).toBe('aac');
      // Synchronisation : flash (image) et bip (son) au même instant, à une image près.
      const flash = firstAbove(output, 'signalstats', 'lavfi.signalstats.YAVG', 100, false);
      const beep = firstAbove(
        output,
        'astats=metadata=1:reset=1',
        'lavfi.astats.Overall.RMS_level',
        -30,
        true,
      );
      expect(flash).not.toBeNull();
      expect(beep).not.toBeNull();
      expect(Math.abs(flash! - beep!)).toBeLessThan(0.05);
      // Et le flash est bien à 8 s de l'original.
      expect(Math.abs(flash! - (8 - r.actualStartMs / 1000))).toBeLessThan(0.15);
      expect(sha(src)).toBe(before);
      expect(readdirSync(out).some((f) => f.endsWith('.part'))).toBe(false);
      // Délai assez long pour que le délai de sécurité de l'export (et son diagnostic) s'exprime.
    }, 150_000);
  }

  it('piste unique : exportée seule ; aucune piste autorisée, sortie hors du dossier ou bornes invalides : refus', async () => {
    const base = {
      ffmpegPath: FFMPEG,
      ffprobePath: FFPROBE,
      inputPath: sources['mkv']!,
      allowedDir: out,
      startMs: 1000,
      endMs: 4000,
    };
    await exportRawClip({ ...base, outputPath: path.join(out, 'une.mp4'), audioIndexes: [1] });
    expect((await probeMedia(FFPROBE, path.join(out, 'une.mp4'))).audioTracks).toHaveLength(1);
    await expect(
      exportRawClip({ ...base, outputPath: path.join(out, 'muet.mp4'), audioIndexes: [] }),
    ).rejects.toMatchObject({ code: 'EXPORT_CONSENT_REQUIRED' });
    await expect(
      exportRawClip({ ...base, outputPath: path.join(dir, 'a-cote.mp4'), audioIndexes: [0] }),
    ).rejects.toMatchObject({ code: 'UNSAFE_OUTPUT_PATH' });
    await expect(
      exportRawClip({
        ...base,
        outputPath: path.join(out, 'x.mp4'),
        audioIndexes: [0],
        startMs: 5000,
        endMs: 4000,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(existsSync(path.join(out, 'muet.mp4'))).toBe(false);
  });

  it('annulation : aucun fichier laissé', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      exportRawClip({
        ffmpegPath: FFMPEG,
        ffprobePath: FFPROBE,
        inputPath: sources['mkv']!,
        outputPath: path.join(out, 'annule.mp4'),
        allowedDir: out,
        startMs: 0,
        endMs: 3000,
        audioIndexes: [0],
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(existsSync(path.join(out, 'annule.mp4'))).toBe(false);
  });
});
