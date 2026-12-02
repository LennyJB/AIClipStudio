import { describe, expect, it } from 'vitest';
import { rawExportArgs, rawExportTimeoutMs } from './raw-export';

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

  it('mixage : chaque piste bornée dans le filtre (le mixage se termine seul), fin décalée du début MPEG-TS', () => {
    const a = rawExportArgs({ ...base, audioIndexes: [0, 2], formatStartSec: 1.4 });
    const f = a[a.indexOf('-filter_complex') + 1]!;
    expect(f).toBe(
      '[0:a:0]atrim=end=13.400[t0];[0:a:2]atrim=end=13.400[t1];' +
        '[t0][t1]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[mix]',
    );
    expect(a[a.indexOf('-to') + 1]).toBe('13.400');
  });

  it('délai de sécurité : 60 s + 5 × la durée de l’extrait', () => {
    expect(rawExportTimeoutMs(30_000)).toBe(210_000);
    expect(rawExportTimeoutMs(-5)).toBe(60_000);
  });
});
