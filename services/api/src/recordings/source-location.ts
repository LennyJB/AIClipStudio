/**
 * Où se trouve l'original : disque local, ou dossier synchronisé avec un service en ligne
 * (Google Drive, OneDrive, Dropbox, iCloud). Dans le second cas, le fichier peut n'être présent
 * qu'« en ligne » : chaque lecture (vérification d'intégrité, rendu, éditeur) attend alors son
 * téléchargement, ce qui peut prendre de longues minutes pour un enregistrement de plusieurs Go.
 *
 * Limite assumée : Google Drive pour ordinateur expose un lecteur virtuel dont les fichiers ont
 * tous l'attribut « Normal » : on sait qu'un fichier est SUR Google Drive, pas s'il est déjà
 * disponible hors connexion. Le message reste donc conditionnel (« peut être »).
 */
import { execFile } from 'node:child_process';
import path from 'node:path';

export type CloudProvider = 'google_drive' | 'onedrive' | 'dropbox' | 'icloud';

export interface SourceLocation {
  kind: 'local' | 'cloud_sync';
  provider: CloudProvider | null;
}

export const PROVIDER_LABELS: Record<CloudProvider, string> = {
  google_drive: 'Google Drive',
  onedrive: 'OneDrive',
  dropbox: 'Dropbox',
  icloud: 'iCloud Drive',
};

const PATH_RULES: readonly [RegExp, CloudProvider][] = [
  [/[\\/](mon drive|my drive|google drive|drive partag[ée]s|shared drives)[\\/]/iu, 'google_drive'],
  [/[\\/]onedrive( - [^\\/]+)?[\\/]/iu, 'onedrive'],
  [/[\\/]dropbox[\\/]/iu, 'dropbox'],
  [/[\\/](iclouddrive|icloud drive)[\\/]/iu, 'icloud'],
];

const LABEL_RULES: readonly [RegExp, CloudProvider][] = [
  [/google drive/iu, 'google_drive'],
  [/onedrive/iu, 'onedrive'],
  [/dropbox/iu, 'dropbox'],
];

/** Classement PUR, à partir du chemin et du nom du volume (Windows), s'il est connu. */
export function classifySourcePath(filePath: string, volumeLabel: string | null): SourceLocation {
  for (const [re, provider] of LABEL_RULES) {
    if (volumeLabel && re.test(volumeLabel)) return { kind: 'cloud_sync', provider };
  }
  for (const [re, provider] of PATH_RULES) {
    if (re.test(filePath)) return { kind: 'cloud_sync', provider };
  }
  return { kind: 'local', provider: null };
}

/** Lettre de lecteur d'un chemin Windows absolu (« G »), sinon null. */
export function driveLetter(filePath: string): string | null {
  const m = /^([a-z]):[\\/]/iu.exec(filePath);
  return m ? m[1]!.toUpperCase() : null;
}

export type VolumeLabelReader = (letter: string) => Promise<string | null>;

/** Nom du volume Windows (« Google Drive »), lu une fois par lecteur ; null hors Windows. */
export const windowsVolumeLabel: VolumeLabelReader = (letter) =>
  new Promise((resolve) => {
    if (process.platform !== 'win32' || !/^[A-Z]$/u.test(letter)) return resolve(null);
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${letter}:'").VolumeName`,
      ],
      { windowsHide: true, timeout: 10_000 },
      (err, stdout) => resolve(err ? null : stdout.trim() || null),
    );
  });

/** Emplacement des originaux, avec le nom de chaque lecteur mis en cache. */
export class SourceLocations {
  private readonly labels = new Map<string, Promise<string | null>>();

  constructor(private readonly readLabel: VolumeLabelReader = windowsVolumeLabel) {}

  async locate(filePath: string): Promise<SourceLocation> {
    const letter = driveLetter(path.resolve(filePath)) ?? driveLetter(filePath);
    let label: string | null = null;
    if (letter) {
      let cached = this.labels.get(letter);
      if (!cached) {
        cached = this.readLabel(letter).catch(() => null);
        this.labels.set(letter, cached);
      }
      label = await cached;
    }
    return classifySourcePath(filePath, label);
  }
}
