import { describe, expect, it } from 'vitest';
import { rawExportArgs, rawExportTimeoutMs, rawMixArgs, rawMuxArgs } from './raw-export';

const base = { inputPath: 'in.mkv', outputPath: 'out.mp4', startMs: 6500, endMs: 12_000 };

describe('export brut : arguments FFmpeg', () => {
  it('vidéo copiée, début sur image clé avec horodatages d’origine, fin absolue', () => {
    const a = rawExportArgs({ ...base, audioIndexes: [1] });
    expect(a).toEqual(expect.arrayContaining(['-noaccurate_seek', '-copyts', '-c:v', 'copy']));
    expect(a[a.indexOf('-ss') + 1]).toBe('6.500');
    expect(a[a.indexOf('-to') + 1]).toBe('12.000');
    expect(a).toContain('0:a:1');
    expect(a).not.toContain('-filter_complex');
  });

  it('mixage : coupe tout copié (sans filtre), puis mixage seul, puis assemblage copié', () => {
    const a = rawExportArgs({ ...base, audioIndexes: [0, 2], formatStartSec: 1.4 });
    expect(a).not.toContain('-filter_complex');
    expect(a[a.indexOf('-to') + 1]).toBe('13.400');
    expect(a).toEqual(expect.arrayContaining(['0:a:0', '0:a:2', '-c:a', 'copy', 'matroska']));
    const m = rawMixArgs('coupe.mkv', 2, 'son.m4a');
    expect(m[m.indexOf('-filter_complex') + 1]).toBe(
      '[0:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[n0];' +
        '[0:a:1]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[n1];' +
        '[n0][n1]amix=inputs=2:duration=longest:normalize=0[mix]',
    );
    expect(m).not.toContain('-ss');
    expect(m).not.toContain('-to');
    expect(m).not.toContain('copy');
    const x = rawMuxArgs('coupe.mkv', 'son.m4a', 'out.mp4');
    expect(x).toEqual(expect.arrayContaining(['0:v:0', '1:a:0', '-c', 'copy']));
    expect(x).not.toContain('-filter_complex');
  });

  it('délai de sécurité : 60 s + 5 × la durée de l’extrait', () => {
    expect(rawExportTimeoutMs(30_000)).toBe(210_000);
    expect(rawExportTimeoutMs(-5)).toBe(60_000);
  });
});
