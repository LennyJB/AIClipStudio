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
  // Fin ABSOLUE dans l'original (horodatages conservés par -copyts).
  const end = (i.endMs / 1000 + (i.formatStartSec ?? 0)).toFixed(3);
  // Mixage : chaque piste est bornée DANS le filtre (atrim) pour que le mixage se termine de
  // lui-même. Sans cela, FFmpeg récent (≥ 7) peut attendre indéfiniment un filtre qui ne
  // s'arrête qu'à la limite de sortie (-to) — constaté avec FFmpeg 9.1 sous Windows.
  const audio =
    n === 1
      ? ['-map', `0:a:${i.audioIndexes[0]}`]
      : [
          '-filter_complex',
          `${i.audioIndexes.map((a, k) => `[0:a:${a}]atrim=end=${end}[t${k}]`).join(';')};` +
            `${i.audioIndexes.map((_, k) => `[t${k}]`).join('')}amix=inputs=${n}:duration=longest:dropout_transition=0:normalize=0[mix]`,
          '-map',
          '[mix]',
        ];
  return [
    '-nostdin',
    '-hide_banner',
    '-v',
    'warning',
    '-y',
    '-noaccurate_seek',
    '-ss',
    sec(i.startMs),
    '-copyts',
    '-i',
    i.inputPath,
    // Avec -copyts, -to est un horodatage ABSOLU du fichier : on y ajoute son début.
    '-to',
    end,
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

/** Délai maximal d'un export : 60 s + 5 × la durée de l'extrait. */
export const rawExportTimeoutMs = (clipMs: number) => 60_000 + 5 * Math.max(0, clipMs);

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
  // Délai de sécurité : une copie sans ré-encodage est rapide ; un FFmpeg bloqué ne doit
  // jamais immobiliser la file de traitements. Annulation externe toujours prise en compte.
  const limitMs = rawExportTimeoutMs(i.endMs - i.startMs);
  const watchdog = new AbortController();
  const timer = setTimeout(() => watchdog.abort('timeout'), limitMs);
  const onAbort = () => watchdog.abort(i.signal?.reason);
  i.signal?.addEventListener('abort', onAbort, { once: true });
  if (i.signal?.aborted) watchdog.abort(i.signal.reason);
  let r;
  try {
    r = await runProcess(i.ffmpegPath, rawExportArgs({ ...i, outputPath: tmp, formatStartSec }), {
      signal: watchdog.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    i.signal?.removeEventListener('abort', onAbort);
    await rm(tmp, { force: true });
    if (isSpawnNotFound(err))
      throw new AppError('TOOL_MISSING', `FFmpeg introuvable (${i.ffmpegPath})`);
    throw err;
  }
  clearTimeout(timer);
  i.signal?.removeEventListener('abort', onAbort);
  if (r.aborted) {
    await rm(tmp, { force: true });
    if (watchdog.signal.reason === 'timeout' && !i.signal?.aborted) {
      throw new AppError(
        'MEDIA_EXTRACT_FAILED',
        `Export interrompu : FFmpeg n’a pas terminé en ${Math.round(limitMs / 1000)} s`,
        // Diagnostic interne (journaux, tests) : jamais renvoyé tel quel au client.
        { details: { stderrTail: r.stderrTail.slice(-4000) } },
      );
    }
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
