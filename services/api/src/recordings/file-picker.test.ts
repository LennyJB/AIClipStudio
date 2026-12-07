import { describe, expect, it } from 'vitest';
import {
  encodePowerShell,
  fileNameOf,
  filterPickedPaths,
  parsePickerOutput,
  PICKER_SCRIPT,
  REFERENCE_EXTENSIONS,
  REFERENCE_PICKER_SCRIPT,
} from './file-picker';

describe('fenêtre native de sélection (Windows)', () => {
  it('script constant : sélection multiple, formats du projet, sortie JSON UTF-8', () => {
    expect(PICKER_SCRIPT).toContain('$dialog.Multiselect = $true');
    expect(PICKER_SCRIPT).toContain('*.mkv;*.mp4;*.mov;*.m4v;*.ts');
    expect(PICKER_SCRIPT).toContain('[Console]::OutputEncoding = [System.Text.Encoding]::UTF8');
    expect(PICKER_SCRIPT).toContain('ConvertTo-Json -Compress -InputObject @($dialog.FileNames)');
    // Fenêtre au premier plan (sinon elle s'ouvrirait derrière le navigateur).
    expect(PICKER_SCRIPT).toContain('$owner.TopMost = $true');
  });

  it('encodage -EncodedCommand : UTF-16LE en base64, réversible', () => {
    const enc = encodePowerShell(PICKER_SCRIPT);
    expect(Buffer.from(enc, 'base64').toString('utf16le')).toBe(PICKER_SCRIPT);
  });

  it('lit la sortie : tableau de chemins (accents, BOM, lignes parasites)', () => {
    expect(parsePickerOutput('["D:\\\\Vidéos\\\\été.mkv","D:\\\\b.mp4"]\r\n')).toEqual([
      'D:\\Vidéos\\été.mkv',
      'D:\\b.mp4',
    ]);
    expect(parsePickerOutput('\uFEFF[]')).toEqual([]);
    expect(parsePickerOutput('avertissement\n["C:\\\\a.ts"]')).toEqual(['C:\\a.ts']);
    expect(() => parsePickerOutput('pas du json')).toThrow(/illisible/);
    expect(() => parsePickerOutput('{"a":1}')).toThrow(/inattendue/);
    expect(() => parsePickerOutput('[1,2]')).toThrow(/inattendue/);
  });

  it('ne garde que les vidéos prises en charge, sans doublon', () => {
    const abs = process.platform === 'win32' ? 'C:\\v\\' : '/v/';
    const { accepted, rejected } = filterPickedPaths([
      `${abs}a.MKV`,
      `${abs}a.MKV`,
      `${abs}b.ts`,
      `${abs}c.avi`,
      `${abs}sans-extension`,
      'relatif.mp4',
    ]);
    expect(accepted).toEqual([`${abs}a.MKV`, `${abs}b.ts`]);
    expect(rejected.map((r) => r.fileName)).toEqual(['c.avi', 'sans-extension', 'relatif.mp4']);
  });

  it('variante des références : script constant limité à MP4, MOV, M4V', () => {
    expect(REFERENCE_PICKER_SCRIPT).toContain('Importer des vidéos de référence');
    expect(REFERENCE_PICKER_SCRIPT).toContain('Vidéos (MP4, MOV, M4V)|*.mp4;*.mov;*.m4v|');
    expect(REFERENCE_PICKER_SCRIPT).not.toContain('*.mkv');
    expect(REFERENCE_PICKER_SCRIPT).toContain('$dialog.Multiselect = $true');
    const abs = process.platform === 'win32' ? 'C:\\v\\' : '/v/';
    const { accepted, rejected } = filterPickedPaths(
      [`${abs}a.mp4`, `${abs}b.MOV`, `${abs}c.mkv`],
      REFERENCE_EXTENSIONS,
    );
    expect(accepted).toEqual([`${abs}a.mp4`, `${abs}b.MOV`]);
    expect(rejected).toEqual([
      { fileName: 'c.mkv', reason: 'format non pris en charge (.mkv) : MP4, MOV, M4V attendu' },
    ]);
  });

  it('nom de fichier : chemins Windows et POSIX, sur toutes les plateformes', () => {
    expect(fileNameOf('C:\\Vidéos\\stream.mkv')).toBe('stream.mkv');
    expect(fileNameOf('/home/v/b.mp4')).toBe('b.mp4');
    expect(fileNameOf('seul.ts')).toBe('seul.ts');
  });
});
