/**
 * Sélection de fichiers par la fenêtre NATIVE de Windows (OpenFileDialog).
 *
 * Un navigateur ne transmet jamais le chemin d'un fichier choisi dans un `<input type="file">`,
 * et copier un enregistrement de 20 à 40 Go dans le stockage serait inacceptable : c'est donc le
 * serveur LOCAL (même machine, même session Windows) qui ouvre l'explorateur et récupère les
 * chemins. Les fichiers restent référencés, jamais copiés ni modifiés.
 *
 * Sécurité : le script PowerShell est entièrement CONSTANT (aucune donnée de la requête n'y est
 * insérée) ; il est transmis encodé (`-EncodedCommand`), sans shell. Les chemins renvoyés sont
 * revérifiés (absolus, extension prise en charge) avant tout import.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { AppError, SUPPORTED_EXTENSIONS } from '@acs/shared';

/**
 * Usage de la fenêtre : enregistrements (tous les formats pris en charge) ou vidéos de
 * référence montées (MP4, MOV, M4V : formats d'export des montages publiés).
 */
export type PickPurpose = 'recordings' | 'references';

/** Formats proposés pour une vidéo de référence montée (sous-ensemble des formats pris en charge). */
export const REFERENCE_EXTENSIONS = ['.mp4', '.mov', '.m4v'] as const;

export interface FilePicker {
  /** Vrai si une fenêtre de sélection native peut être ouverte sur cette machine. */
  readonly available: boolean;
  /** Ouvre la fenêtre et renvoie les chemins choisis ([] si l'utilisateur annule). */
  pickVideos(purpose?: PickPurpose): Promise<string[]>;
}

/** Délai maximal d'une sélection (la fenêtre est fermée au-delà). */
export const PICKER_TIMEOUT_MS = 15 * 60_000;

const patternsOf = (exts: readonly string[]) => exts.map((e) => `*${e}`).join(';');
const labelsOf = (exts: readonly string[]) => exts.map((e) => e.slice(1).toUpperCase()).join(', ');

/**
 * Script PowerShell CONSTANT. La fenêtre est rattachée à une fenêtre invisible « toujours au
 * premier plan » : sinon elle s'ouvrirait derrière le navigateur. Sortie : tableau JSON en UTF-8.
 */
function pickerScript(title: string, exts: readonly string[]) {
  return [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '[System.Windows.Forms.Application]::EnableVisualStyles()',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.ShowInTaskbar = $false',
    '$owner.Opacity = 0',
    "$owner.StartPosition = 'CenterScreen'",
    '$owner.Show()',
    '$owner.Activate()',
    '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
    `$dialog.Title = '${title}'`,
    `$dialog.Filter = 'Vidéos (${labelsOf(exts)})|${patternsOf(exts)}|Tous les fichiers (*.*)|*.*'`,
    '$dialog.Multiselect = $true',
    '$dialog.CheckFileExists = $true',
    '$dialog.RestoreDirectory = $true',
    '$result = $dialog.ShowDialog($owner)',
    '$owner.Close()',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK) {',
    '  ConvertTo-Json -Compress -InputObject @($dialog.FileNames)',
    '} else {',
    "  '[]'",
    '}',
  ].join('\n');
}

export const PICKER_SCRIPT = pickerScript(
  'AI Clip Studio - Importer des enregistrements',
  SUPPORTED_EXTENSIONS,
);
/** Variante CONSTANTE pour les vidéos de référence montées. */
export const REFERENCE_PICKER_SCRIPT = pickerScript(
  'AI Clip Studio - Importer des vidéos de référence',
  REFERENCE_EXTENSIONS,
);

/** `-EncodedCommand` attend le script en UTF-16LE, encodé en base64. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Lecture stricte de la sortie du script : un tableau JSON de chaînes, rien d'autre. */
export function parsePickerOutput(stdout: string): string[] {
  const line = stdout.trim().split(/\r?\n/).pop() ?? '';
  let data: unknown;
  try {
    data = JSON.parse(line.replace(/^\uFEFF/u, ''));
  } catch (cause) {
    throw new AppError('INTERNAL', 'Réponse illisible de la fenêtre de sélection', { cause });
  }
  if (!Array.isArray(data) || !data.every((p) => typeof p === 'string')) {
    throw new AppError('INTERNAL', 'Réponse inattendue de la fenêtre de sélection');
  }
  return data as string[];
}

/** Nom d'un fichier, quel que soit le séparateur (chemins Windows lus aussi sous Linux). */
export const fileNameOf = (p: string) => p.split(/[\\/]/u).pop() ?? p;

/** Sépare les fichiers acceptés de ceux refusés (non absolus ou format non pris en charge). */
export function filterPickedPaths(
  paths: readonly string[],
  extensions: readonly string[] = SUPPORTED_EXTENSIONS,
): {
  accepted: string[];
  rejected: { fileName: string; reason: string }[];
} {
  const expected = labelsOf(extensions);
  const accepted: string[] = [];
  const rejected: { fileName: string; reason: string }[] = [];
  for (const p of [...new Set(paths)]) {
    // Format vérifié d'abord : c'est la raison la plus utile à afficher.
    const ext = path.extname(fileNameOf(p)).toLowerCase();
    if (!extensions.includes(ext)) {
      rejected.push({
        fileName: fileNameOf(p),
        reason: `format non pris en charge (${ext || 'aucune extension'}) : ${expected} attendu`,
      });
    } else if (!path.isAbsolute(p)) {
      rejected.push({ fileName: fileNameOf(p), reason: 'chemin non absolu' });
    } else accepted.push(p);
  }
  return { accepted, rejected };
}

/** Fenêtre native de Windows, via PowerShell (présent sur toute installation de Windows). */
export class WindowsFilePicker implements FilePicker {
  readonly available = process.platform === 'win32';
  private open = false;

  constructor(private readonly powershell = 'powershell.exe') {}

  async pickVideos(purpose: PickPurpose = 'recordings'): Promise<string[]> {
    if (!this.available) {
      throw new AppError(
        'TOOL_MISSING',
        'La fenêtre de sélection de fichiers n’est disponible que sous Windows (sinon : npm run import)',
      );
    }
    // Une seule fenêtre à la fois : un double clic n'en ouvre jamais deux.
    if (this.open) throw new AppError('CONFLICT', 'Une fenêtre de sélection est déjà ouverte');
    this.open = true;
    try {
      return parsePickerOutput(
        await this.run(purpose === 'references' ? REFERENCE_PICKER_SCRIPT : PICKER_SCRIPT),
      );
    } finally {
      this.open = false;
    }
  }

  private run(script: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        this.powershell,
        [
          '-NoProfile',
          '-NonInteractive',
          '-STA',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          encodePowerShell(script),
        ],
        { windowsHide: true, shell: false },
      );
      let out = '';
      let err = '';
      const timer = setTimeout(() => child.kill(), PICKER_TIMEOUT_MS);
      child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
      child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
      child.on('error', (cause) => {
        clearTimeout(timer);
        reject(new AppError('TOOL_MISSING', 'PowerShell introuvable', { cause }));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else
          reject(
            new AppError('INTERNAL', `Fenêtre de sélection fermée sur une erreur (code ${code})`, {
              details: { stderr: err.slice(-1000) },
            }),
          );
      });
    });
  }
}
