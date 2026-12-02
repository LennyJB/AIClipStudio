/**
 * Export « brut » d'un extrait : MP4 au format d'ORIGINE (16:9, même résolution), vidéo COPIÉE
 * sans ré-encodage, une seule piste son MIXÉE (seulement les pistes autorisées à l'export).
 *
 * Copie directe = la coupe ne peut commencer que sur une image clé. Pour garder le son
 * synchronisé, image ET son démarrent à la même position (l'image clé où le lecteur se place) et
 * s'arrêtent au même instant absolu :
 *  - `-noaccurate_seek -ss` : les deux flux démarrent là où le démultiplexeur se place (image clé
 *    à ou avant le début demandé ; avec un MKV, parfois plusieurs secondes avant) ;
 *  - `-copyts` + `-to` : la fin est un instant ABSOLU de l'original, identique pour les deux flux ;
 *  - `-avoid_negative_ts make_zero` : le fichier commence à 0.
 * Le début réel est donc ≤ au début demandé ; il est mesuré et renvoyé.
 *
 * Lecture seule de l'original, sans shell ; sortie limitée au dossier autorisé.
 */
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '@acs/shared';
import { probeMedia } from './probe';
import { isSpawnNotFound, runProcess } from './process';
import { assertSafeOutputPath } from './safe-path';

export interface RawExportInput {
  ffmpegPath: string;
  ffprobePath: string;
  inputPath: string;
  outputPath: string;
  /** Dossier où l'écriture est autorisée (jamais à côté de l'original). */
  allowedDir: string;
  startMs: number;
  endMs: number;
  /** Index des pistes audio (parmi les pistes audio) à mixer ; vide : refus. */
  audioIndexes: readonly number[];
  signal?: AbortSignal;
}

export interface RawExportResult {
  /** Début réel dans l'original (image clé), ≤ au début demandé. */
  actualStartMs: number;
  endMs: number;
  durationMs: number;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
}

const sec = (ms: number) => (ms / 1000).toFixed(3);

/** Arguments FFmpeg (exposés pour les tests). */
export function rawExportArgs(i: {
  inputPath: string;
  outputPath: string;
  startMs: number;
  endMs: number;
  audioIndexes: readonly number[];
  /** Début des horodatages du fichier (s) : non nul en MPEG-TS (≈ 1,4 s). */
  formatStartSec?: number;
}): string[] {
  const n = i.audioIndexes.length;
  const audio =
    n === 1
      ? ['-map', `0:a:${i.audioIndexes[0]}`]
      : [
          '-filter_complex',
          `${i.audioIndexes.map((a) => `[0:a:${a}]`).join('')}amix=inputs=${n}:duration=longest:dropout_transition=0:normalize=0[mix]`,
          '-map',
          '[mix]',
        ];
  return [
    '-nostdin',
    '-hide_banner',
    '-v',
    'error',
    '-y',
    '-noaccurate_seek',
    '-ss',
    sec(i.startMs),
    '-copyts',
    '-i',
    i.inputPath,
    // Avec -copyts, -to est un horodatage ABSOLU du fichier : on y ajoute son début.
    '-to',
    (i.endMs / 1000 + (i.formatStartSec ?? 0)).toFixed(3),
    '-map',
    '0:v:0',
    '-c:v',
    'copy',
    ...audio,
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-avoid_negative_ts',
    'make_zero',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    i.outputPath,
  ];
}

/** Début des horodatages du conteneur (s), 0 si inconnu. */
async function formatStart(ffprobePath: string, file: string): Promise<number> {
  try {
    const r = await runProcess(
      ffprobePath,
      ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'csv=p=0', file],
      { captureStdout: true },
    );
    const v = Number(r.stdout.trim());
    return r.exitCode === 0 && Number.isFinite(v) ? v : 0;
  } catch (err) {
    if (isSpawnNotFound(err))
      throw new AppError('TOOL_MISSING', `ffprobe introuvable (${ffprobePath})`);
    throw err;
  }
}

export async function exportRawClip(i: RawExportInput): Promise<RawExportResult> {
  if (!(i.startMs >= 0 && i.endMs > i.startMs)) {
    throw new AppError('VALIDATION_FAILED', 'Bornes de l’extrait invalides');
  }
  if (!i.audioIndexes.length) {
    throw new AppError('EXPORT_CONSENT_REQUIRED', 'Aucune piste audio autorisée à l’export');
  }
  assertSafeOutputPath(i.outputPath, i.allowedDir, i.inputPath);
  const formatStartSec = await formatStart(i.ffprobePath, i.inputPath);
  // Écriture dans un fichier temporaire du même dossier, puis renommage : jamais de fichier
  // final à moitié écrit.
  const tmp = path.join(path.dirname(i.outputPath), `.${path.basename(i.outputPath)}.part`);
  let r;
  try {
    r = await runProcess(i.ffmpegPath, rawExportArgs({ ...i, outputPath: tmp, formatStartSec }), {
      ...(i.signal ? { signal: i.signal } : {}),
    });
  } catch (err) {
    await rm(tmp, { force: true });
    if (isSpawnNotFound(err))
      throw new AppError('TOOL_MISSING', `FFmpeg introuvable (${i.ffmpegPath})`);
    throw err;
  }
  if (r.aborted) {
    await rm(tmp, { force: true });
    throw new AppError('CANCELLED', 'Export annulé');
  }
  if (r.exitCode !== 0) {
    await rm(tmp, { force: true });
    // Les messages de FFmpeg peuvent contenir des chemins : jamais relayés tels quels.
    throw new AppError(
      'MEDIA_EXTRACT_FAILED',
      'Export impossible (le codec vidéo de l’original ne peut peut-être pas être copié en MP4)',
    );
  }
  const info = await probeMedia(i.ffprobePath, tmp);
  const durationMs = Math.round((info.durationSec ?? 0) * 1000);
  if (durationMs <= 0 || !info.video) {
    await rm(tmp, { force: true });
    throw new AppError('MEDIA_EXTRACT_FAILED', 'Export vide ou sans image');
  }
  await rename(tmp, i.outputPath);
  return {
    actualStartMs: Math.max(0, Math.min(i.startMs, i.endMs - durationMs)),
    endMs: i.endMs,
    durationMs,
    width: info.video.width ?? null,
    height: info.video.height ?? null,
    videoCodec: info.video.codec ?? null,
  };
}
