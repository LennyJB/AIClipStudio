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
 * Plusieurs pistes son : trois passes (coupe tout copiée → mixage du son seul → assemblage
 * copié), chacune sans mélange de filtre, de copie et de coupe (blocage de FFmpeg 9.1 sous
 * Windows sinon).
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

/** Coupe (commune aux deux variantes) : début sur image clé, horodatages d'origine, fin absolue. */
function cutArgs(i: {
  inputPath: string;
  startMs: number;
  endMs: number;
  formatStartSec?: number;
}) {
  // Avec -copyts, -to est un horodatage ABSOLU du fichier : on y ajoute son début (MPEG-TS).
  const end = (i.endMs / 1000 + (i.formatStartSec ?? 0)).toFixed(3);
  return ['-noaccurate_seek', '-ss', sec(i.startMs), '-copyts', '-i', i.inputPath, '-to', end];
}

const HEAD = ['-nostdin', '-hide_banner', '-v', 'warning', '-y'];
const TAIL = ['-sn', '-dn', '-map_metadata', '-1'];

/**
 * Arguments FFmpeg de la COUPE (exposés pour les tests).
 *  - une piste : MP4 final directement (vidéo copiée, son ré-encodé en AAC) ;
 *  - plusieurs pistes : Matroska intermédiaire, TOUT copié (vidéo et pistes son autorisées),
 *    sans aucun filtre. Le mixage se fait ensuite, sur ce fichier déjà coupé.
 * Filtre + copie + coupe dans un même FFmpeg bloque avec FFmpeg 9.1 sous Windows (constaté en
 * CI) : chaque passe ne fait donc qu'une seule de ces choses.
 */
export function rawExportArgs(i: {
  inputPath: string;
  outputPath: string;
  startMs: number;
  endMs: number;
  audioIndexes: readonly number[];
  /** Début des horodatages du fichier (s) : non nul en MPEG-TS (≈ 1,4 s). */
  formatStartSec?: number;
}): string[] {
  const audio = i.audioIndexes.flatMap((a) => ['-map', `0:a:${a}`]);
  const single = i.audioIndexes.length === 1;
  return [
    ...HEAD,
    ...cutArgs(i),
    '-map',
    '0:v:0',
    ...audio,
    '-c:v',
    'copy',
    ...(single ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'copy']),
    ...TAIL,
    '-avoid_negative_ts',
    'make_zero',
    ...(single ? ['-movflags', '+faststart', '-f', 'mp4'] : ['-f', 'matroska']),
    i.outputPath,
  ];
}

/**
 * Mixage des pistes son du fichier coupé (son seul, AAC) : aucune coupe, aucune copie.
 * Même forme que le mixage du rendu (éprouvé sous Windows) : chaque piste est d'abord ramenée à
 * un format commun (48 kHz, stéréo, flottant), puis mixée sans `dropout_transition` (le mixage
 * direct de pistes de formats différents, avec `dropout_transition=0`, bloquait FFmpeg 9.1 sous
 * Windows sans aucun message).
 */
export function rawMixArgs(cutPath: string, tracks: number, outputPath: string): string[] {
  const norm = Array.from(
    { length: tracks },
    (_, k) => `[0:a:${k}]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[n${k}]`,
  ).join(';');
  const inputs = Array.from({ length: tracks }, (_, k) => `[n${k}]`).join('');
  return [
    ...HEAD,
    '-i',
    cutPath,
    '-filter_complex',
    `${norm};${inputs}amix=inputs=${tracks}:duration=longest:normalize=0[mix]`,
    '-map',
    '[mix]',
    '-vn',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    ...TAIL,
    '-f',
    'mp4',
    outputPath,
  ];
}

/** Assemblage final : image du fichier coupé + son mixé, tout copié. */
export function rawMuxArgs(cutPath: string, mixPath: string, outputPath: string): string[] {
  return [
    ...HEAD,
    '-i',
    cutPath,
    '-i',
    mixPath,
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c',
    'copy',
    ...TAIL,
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    outputPath,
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
  // Écriture dans des fichiers temporaires du même dossier, puis renommage : jamais de fichier
  // final à moitié écrit.
  const dir = path.dirname(i.outputPath);
  const base = path.basename(i.outputPath);
  const tmp = path.join(dir, `.${base}.part`);
  const cut = path.join(dir, `.${base}.coupe.part`);
  const mix = path.join(dir, `.${base}.son.part`);
  const cleanup = () =>
    Promise.all([tmp, cut, mix].map((f) => rm(f, { force: true }))).then(() => undefined);
  // Délai de sécurité (toutes passes confondues) : une copie sans ré-encodage est rapide ; un
  // FFmpeg bloqué ne doit jamais immobiliser la file de traitements. Annulation externe toujours
  // prise en compte.
  const limitMs = rawExportTimeoutMs(i.endMs - i.startMs);
  const watchdog = new AbortController();
  const timer = setTimeout(() => watchdog.abort('timeout'), limitMs);
  const onAbort = () => watchdog.abort(i.signal?.reason);
  i.signal?.addEventListener('abort', onAbort, { once: true });
  if (i.signal?.aborted) watchdog.abort(i.signal.reason);

  const step = async (name: string, args: string[]) => {
    const t0 = Date.now();
    let r;
    try {
      r = await runProcess(i.ffmpegPath, args, { signal: watchdog.signal });
    } catch (err) {
      if (isSpawnNotFound(err))
        throw new AppError('TOOL_MISSING', `FFmpeg introuvable (${i.ffmpegPath})`);
      throw err;
    }
    if (r.aborted) {
      if (watchdog.signal.reason === 'timeout' && !i.signal?.aborted) {
        throw new AppError(
          'MEDIA_EXTRACT_FAILED',
          `Export interrompu : FFmpeg n’a pas terminé en ${Math.round(limitMs / 1000)} s`,
          // Diagnostic interne (journaux, tests) : jamais renvoyé tel quel au client.
          {
            details: {
              step: name,
              elapsedMs: Date.now() - t0,
              stderrTail: r.stderrTail.slice(-4000),
            },
          },
        );
      }
      throw new AppError('CANCELLED', 'Export annulé');
    }
    if (r.exitCode !== 0) {
      // Les messages de FFmpeg peuvent contenir des chemins : jamais relayés tels quels.
      throw new AppError(
        'MEDIA_EXTRACT_FAILED',
        'Export impossible (le codec vidéo de l’original ne peut peut-être pas être copié en MP4)',
      );
    }
  };

  try {
    if (i.audioIndexes.length === 1) {
      await step('export', rawExportArgs({ ...i, outputPath: tmp, formatStartSec }));
    } else {
      await step('coupe', rawExportArgs({ ...i, outputPath: cut, formatStartSec }));
      await step('mixage', rawMixArgs(cut, i.audioIndexes.length, mix));
      await step('assemblage', rawMuxArgs(cut, mix, tmp));
    }
  } catch (err) {
    await cleanup();
    throw err;
  } finally {
    clearTimeout(timer);
    i.signal?.removeEventListener('abort', onAbort);
  }
  await rm(cut, { force: true });
  await rm(mix, { force: true });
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
