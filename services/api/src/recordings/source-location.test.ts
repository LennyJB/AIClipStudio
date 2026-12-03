import { describe, expect, it, vi } from 'vitest';
import { classifySourcePath, driveLetter, SourceLocations } from './source-location';

describe('emplacement de l’original', () => {
  it('reconnaît les dossiers synchronisés par leur chemin', () => {
    const cases: [string, string | null][] = [
      ['G:\\Mon Drive\\Partage Oren\\stream.mkv', 'google_drive'],
      ['G:\\My Drive\\stream.mkv', 'google_drive'],
      ['G:\\Drive partagés\\Équipe\\stream.mkv', 'google_drive'],
      ['C:\\Users\\Lenny\\OneDrive\\Vidéos\\stream.mkv', 'onedrive'],
      ['C:\\Users\\Lenny\\OneDrive - Société\\stream.mkv', 'onedrive'],
      ['D:\\Dropbox\\stream.mp4', 'dropbox'],
      ['C:\\Users\\Lenny\\iCloudDrive\\stream.mov', 'icloud'],
      ['D:\\Rediffusions\\stream.mkv', null],
      ['C:\\Users\\Lenny\\Videos\\drive.mkv', null],
    ];
    for (const [p, provider] of cases) {
      expect(classifySourcePath(p, null), p).toEqual(
        provider ? { kind: 'cloud_sync', provider } : { kind: 'local', provider: null },
      );
    }
  });

  it('reconnaît un lecteur virtuel par son nom de volume, quel que soit le chemin', () => {
    expect(classifySourcePath('G:\\Rediffusions\\a.mkv', 'Google Drive')).toEqual({
      kind: 'cloud_sync',
      provider: 'google_drive',
    });
    expect(classifySourcePath('E:\\a.mkv', 'Données')).toEqual({ kind: 'local', provider: null });
  });

  it('lettre de lecteur', () => {
    expect(driveLetter('g:\\Mon Drive\\a.mkv')).toBe('G');
    expect(driveLetter('/home/a.mkv')).toBeNull();
  });

  it('nom du volume lu une seule fois par lecteur ; une erreur ne bloque rien', async () => {
    const read = vi.fn(async (l: string) => (l === 'G' ? 'Google Drive' : null));
    const loc = new SourceLocations(read);
    expect((await loc.locate('G:\\x\\a.mkv')).provider).toBe('google_drive');
    expect((await loc.locate('G:\\y\\b.mkv')).provider).toBe('google_drive');
    expect((await loc.locate('D:\\z\\c.mkv')).kind).toBe('local');
    expect(read).toHaveBeenCalledTimes(2);
    const failing = new SourceLocations(async () => {
      throw new Error('PowerShell absent');
    });
    expect(await failing.locate('E:\\a.mkv')).toEqual({ kind: 'local', provider: null });
  });
});
