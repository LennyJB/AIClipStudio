import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { checkFile, formatBytes, formatTimecode, parseTimecode, uploadFile } from './upload';

afterEach(() => vi.unstubAllGlobals());

describe('téléversement : utilitaires', () => {
  it('tailles lisibles', () => {
    expect(formatBytes(null)).toBe('—');
    expect(formatBytes(0)).toBe('0 Ko');
    expect(formatBytes(2048)).toBe('2 Ko');
    expect(formatBytes(42 * 1024 * 1024)).toBe('42 Mo');
    expect(formatBytes(8 * 1024 ** 3)).toBe('8 Go');
    expect(formatBytes(1.5 * 1024 ** 3)).toBe('1,5 Go');
  });

  it('codes temporels : saisie et affichage', () => {
    expect(parseTimecode('45')).toBe(45_000);
    expect(parseTimecode('1:05')).toBe(65_000);
    expect(parseTimecode(' 1:02:03 ')).toBe(3_723_000);
    for (const bad of ['', 'abc', '1:60', '1:2:3:4', '-5', '1,5']) {
      expect(parseTimecode(bad)).toBeNull();
    }
    expect(formatTimecode(65_000)).toBe('1:05');
    expect(formatTimecode(3_723_000)).toBe('1:02:03');
  });

  it('contrôle des fichiers choisis : format, vide, taille', () => {
    const exts = ['.mp4', '.mov'];
    expect(checkFile({ name: 'a.MP4', size: 10 }, exts, 100)).toBeNull();
    expect(checkFile({ name: 'a.mkv', size: 10 }, exts, 100)).toBe(
      'Format non pris en charge (.mkv) : MP4, MOV attendus',
    );
    expect(checkFile({ name: 'sans-extension', size: 10 }, exts, 100)).toContain('sans extension');
    expect(checkFile({ name: 'a.mov', size: 0 }, exts, 100)).toBe('Fichier vide');
    expect(checkFile({ name: 'a.mov', size: 3 * 1024 ** 3 }, exts, 2 * 1024 ** 3)).toBe(
      'Trop volumineux : 3 Go (2 Go au plus)',
    );
    expect(checkFile({ name: 'a.mov', size: 3 * 1024 ** 3 }, exts, null)).toBeNull();
  });

  it('erreur du serveur transmise telle quelle (code, message, détails)', async () => {
    class X {
      status = 0;
      responseText = '';
      responseType = '';
      upload = { onprogress: null };
      onload: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      send() {
        this.status = 413;
        this.responseText = JSON.stringify({
          error: { code: 'FILE_TOO_LARGE', message: 'Fichier trop volumineux', details: { a: 1 } },
        });
        this.onload?.();
      }
    }
    vi.stubGlobal('XMLHttpRequest', X);
    const err = await uploadFile('/x', new Blob(['a'])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 413,
      code: 'FILE_TOO_LARGE',
      message: 'Fichier trop volumineux',
      details: { a: 1 },
    });
  });
});
