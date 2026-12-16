/**
 * Bibliothèque de médias, VIDÉOS importées (PR C2, docs/plan-references-et-editeur.md) : elles
 * serviront de calques par-dessus le montage (PR C3–C4).
 *
 * Mêmes principes que les images et les sons (`assets.ts`), adaptés à des fichiers volumineux :
 *  1. extension parmi MP4, MOV, M4V, WebM, MKV, puis format reconnu par sa SIGNATURE (ISO BMFF
 *     `ftyp` ou EBML) ; une extension qui contredit le contenu est refusée ;
 *  2. ffprobe avec le DÉMULTIPLEXEUR IMPOSÉ et `-protocol_whitelist file` : aucune lecture
 *     réseau ni d'un autre fichier ; une seule piste vidéo exploitable, au plus une piste audio
 *     retenue, dimensions, cadence et durée bornées AVANT le ré-encodage ;
 *  3. RÉ-ENCODAGE systématique en MP4 standard (H.264 yuv420p, côté ≤ 1920 × 1080, ≤ 60 i/s,
 *     AAC 48 kHz stéréo s'il y a du son, `+faststart`, sans métadonnées ni sous-titres) : seul le
 *     fichier normalisé est conservé ; l'import d'origine est supprimé par l'appelant ;
 *  4. vignette (PNG ≤ 256 px) et forme d'onde (si son) calculées sur le fichier NORMALISÉ.
 *
 * Fichiers jamais lus entièrement en mémoire (empreintes en flux). Arguments en tableau, sans
 * shell ; aucun argument ne vient du contenu du fichier.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { AppError } from '@acs/shared';
import { previewSize, reject, wavPeaks } from './assets';
import { isSpawnNotFound, runProcess } from './process';

/** Version du normaliseur vidéo (incrémentée si la normalisation change). */
export const VIDEO_NORMALIZER_VERSION = 1;

export type VideoSourceFormat = 'mp4' | 'mov' | 'webm' | 'mkv';

/** Démultiplexeur IMPOSÉ (jamais de détection automatique) : ISO BMFF ou Matroska / WebM. */
const DEMUXER: Record<VideoSourceFormat, string> = {
  mp4: 'mov',
  mov: 'mov',
  webm: 'matroska',
  mkv: 'matroska',
};

/** Extensions des vidéos acceptées, par format. */
export const VIDEO_EXTENSIONS: Record<string, VideoSourceFormat[]> = {
  '.mp4': ['mp4', 'mov'],
  '.m4v': ['mp4', 'mov'],
  '.mov': ['mov', 'mp4'],
  '.webm': ['webm', 'mkv'],
  '.mkv': ['mkv', 'webm'],
};

/** Le nom déclaré désigne-t-il une vidéo ? (choix du traitement AVANT la réception). */
export const isVideoFileName = (name: string) =>
  Object.hasOwn(VIDEO_EXTENSIONS, path.extname(name).toLowerCase());

export interface VideoLimits {
  maxBytes: number;
  maxDurationMs: number;
}

export const DEFAULT_VIDEO_LIMITS: VideoLimits = {
  maxBytes: 2048 * 1024 * 1024,
  maxDurationMs: 600_000,
};

/** Côtés et cadence maximaux du fichier NORMALISÉ (jamais agrandi). */
export const VIDEO_MAX_W = 1920;
export const VIDEO_MAX_H = 1080;
export const VIDEO_MAX_FPS = 60;
/** Côté maximal d'une vidéo SOURCE acceptée (au-delà : refus, avant ré-encodage). */
export const VIDEO_SOURCE_MAX_SIDE = 4096;

const ascii = (b: Buffer, s: number, e: number) => b.toString('latin1', s, e);

/** Format d'une vidéo reconnu par ses premiers octets, ou null. */
export function sniffVideoFormat(head: Buffer): VideoSourceFormat | null {
  if (head.length < 12) return null;
  if (ascii(head, 4, 8) === 'ftyp') return ascii(head, 8, 12) === 'qt  ' ? 'mov' : 'mp4';
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return head.subarray(0, 64).includes(Buffer.from('webm')) ? 'webm' : 'mkv';
  }
  return null;
}

/** Extension déclarée cohérente avec le contenu (sinon : extension trompeuse). */
export function checkVideoExtension(fileName: string, format: VideoSourceFormat) {
  const ext = path.extname(fileName).toLowerCase();
  const allowed = VIDEO_EXTENSIONS[ext];
  if (!allowed) {
    throw reject(
      'extension',
      `Extension refusée (${ext || 'aucune'}) : vidéos MP4, MOV, M4V, WebM ou MKV uniquement`,
    );
  }
  if (!allowed.includes(format)) {
    throw reject(
      'extension_mismatch',
      `Extension trompeuse : le contenu est une vidéo ${format.toUpperCase()}, pas ${ext}`,
    );
  }
}

const ProbeSchema = z.object({
  streams: z
    .array(
      z.object({
        codec_type: z.string().optional(),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
        avg_frame_rate: z.string().optional(),
        r_frame_rate: z.string().optional(),
        duration: z.string().optional(),
        disposition: z.record(z.string(), z.number()).optional(),
      }),
    )
    .default([]),
  format: z.object({ duration: z.string().optional() }).optional(),
});

const rate = (r: string | undefined) => {
  const m = /^(\d+)\/(\d+)$/u.exec(r ?? '');
  return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : null;
};

async function run(
  tool: string,
  args: string[],
  opts: { signal?: AbortSignal; onStdoutLine?: (l: string) => void } = {},
) {
  try {
    const r = await runProcess(tool, args, {
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.onStdoutLine ? { onStdoutLine: opts.onStdoutLine, captureStdout: false } : {}),
    });
    if (r.aborted) throw new AppError('CANCELLED', 'Import annulé');
    return r;
  } catch (err) {
    if (isSpawnNotFound(err))
      throw new AppError('TOOL_MISSING', `${tool} introuvable`, { cause: err });
    throw err;
  }
}

const inputArgs = (format: VideoSourceFormat, file: string) => [
  '-protocol_whitelist',
  'file',
  '-f',
  DEMUXER[format],
  '-i',
  file,
];

export interface ProbedVideo {
  width: number;
  height: number;
  fps: number;
  durationMs: number;
  hasAudio: boolean;
}

/** Sonde une vidéo (démultiplexeur imposé) et vérifie ses bornes. */
export async function probeVideo(
  ffprobe: string,
  file: string,
  format: VideoSourceFormat,
  limits: VideoLimits,
  signal?: AbortSignal,
): Promise<ProbedVideo> {
  const r = await run(
    ffprobe,
    [
      '-v',
      'error',
      '-hide_banner',
      '-protocol_whitelist',
      'file',
      '-f',
      DEMUXER[format],
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      file,
    ],
    signal ? { signal } : {},
  );
  if (r.exitCode !== 0) throw reject('corrupt', 'Vidéo illisible ou corrompue');
  let parsed;
  try {
    parsed = ProbeSchema.parse(JSON.parse(r.stdout));
  } catch {
    throw reject('corrupt', 'Vidéo illisible ou corrompue');
  }
  const video = parsed.streams.filter(
    (s) => s.codec_type === 'video' && s.disposition?.['attached_pic'] !== 1,
  );
  const audio = parsed.streams.filter((s) => s.codec_type === 'audio');
  if (video.length < 1) throw reject('streams', 'Aucune image : ce fichier n’est pas une vidéo');
  const v = video[0]!;
  if (!v.width || !v.height) throw reject('corrupt', 'Dimensions de la vidéo illisibles');
  if (v.width > VIDEO_SOURCE_MAX_SIDE || v.height > VIDEO_SOURCE_MAX_SIDE) {
    throw reject(
      'too_big',
      `Vidéo trop grande (${v.width} × ${v.height}, ${VIDEO_SOURCE_MAX_SIDE} px au plus par côté)`,
    );
  }
  const fps = rate(v.avg_frame_rate) ?? rate(v.r_frame_rate);
  if (!fps || fps > 240) throw reject('corrupt', 'Cadence de la vidéo illisible');
  const dur = Number(parsed.format?.duration ?? v.duration ?? NaN);
  if (!Number.isFinite(dur) || dur <= 0) throw reject('corrupt', 'Durée de la vidéo illisible');
  const durationMs = Math.round(dur * 1000);
  if (durationMs > limits.maxDurationMs) {
    throw reject(
      'too_long',
      `Vidéo trop longue (${Math.round(dur)} s, ${Math.round(limits.maxDurationMs / 1000)} s au plus)`,
    );
  }
  return { width: v.width, height: v.height, fps, durationMs, hasAudio: audio.length > 0 };
}

/** Taille normalisée : dans 1920 × 1080 (ou 1080 × 1920 en portrait), jamais agrandie, paire. */
export function normalizedSize(w: number, h: number): { w: number; h: number } {
  const [maxW, maxH] = w >= h ? [VIDEO_MAX_W, VIDEO_MAX_H] : [VIDEO_MAX_H, VIDEO_MAX_W];
  const k = Math.min(1, maxW / w, maxH / h);
  const even = (x: number) => Math.max(2, Math.floor((x * k) / 2) * 2);
  return { w: even(w), h: even(h) };
}

/** Arguments FFmpeg du ré-encodage (exposés pour les tests). */
export function normalizeVideoArgs(
  format: VideoSourceFormat,
  input: string,
  output: string,
  p: Pick<ProbedVideo, 'width' | 'height' | 'fps' | 'hasAudio'>,
): string[] {
  const { w, h } = normalizedSize(p.width, p.height);
  const fps = Math.min(VIDEO_MAX_FPS, Math.round(p.fps * 1000) / 1000);
  return [
    '-nostdin',
    '-v',
    'error',
    '-hide_banner',
    '-y',
    '-progress',
    'pipe:1',
    '-nostats',
    ...inputArgs(format, input),
    '-map',
    '0:v:0',
    ...(p.hasAudio ? ['-map', '0:a:0'] : []),
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-vf',
    `scale=${w}:${h}:flags=lanczos,fps=${fps},format=yuv420p`,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-profile:v',
    'high',
    ...(p.hasAudio ? ['-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-ar', '48000'] : ['-an']),
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    output,
  ];
}

/** Empreinte SHA-256 en flux (fichiers volumineux). */
export async function sha256Stream(file: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

export interface NormalizedVideo {
  sourceFormat: VideoSourceFormat;
  /** MP4 normalisé, dans `workDir`. */
  file: string;
  fileSha256: string;
  sizeBytes: number;
  width: number;
  height: number;
  durationMs: number;
  hasAudio: boolean;
  /** Vignette PNG (côté ≤ 256 px), dans `workDir`. */
  poster: string;
  /** Forme d'onde (pics 0..1) ; null sans son. */
  peaks: number[] | null;
}

export interface ImportVideoOptions {
  ffmpeg: string;
  ffprobe: string;
  input: string;
  declaredName: string;
  workDir: string;
  limits?: VideoLimits;
  signal?: AbortSignal;
  /** Avancement du ré-encodage (0..1). */
  onProgress?: (p: number) => void;
}

const fail = (r: { exitCode: number | null; stderrTail?: string }, what: string) => {
  if (r.exitCode !== 0) throw reject('corrupt', `${what} : vidéo illisible ou corrompue`);
};

/**
 * Valide puis normalise une vidéo importée. Toute anomalie est un REFUS explicite
 * (`ASSET_REJECTED`, raison dans `details.reason`).
 */
export async function importVideoAsset(o: ImportVideoOptions): Promise<NormalizedVideo> {
  const limits = o.limits ?? DEFAULT_VIDEO_LIMITS;
  const st = await stat(o.input);
  if (st.size === 0) throw reject('empty', 'Fichier vide');
  if (st.size > limits.maxBytes) {
    throw reject(
      'too_large',
      `Vidéo trop volumineuse (${Math.ceil(st.size / 1024 / 1024)} Mo, ${Math.floor(limits.maxBytes / 1024 / 1024)} Mo au plus)`,
    );
  }
  const head = Buffer.alloc(64);
  const fh = await open(o.input, 'r');
  try {
    await fh.read(head, 0, 64, 0);
  } finally {
    await fh.close();
  }
  const format = sniffVideoFormat(head);
  if (!format) throw reject('format', 'Format vidéo non reconnu (MP4, MOV, M4V, WebM, MKV)');
  checkVideoExtension(o.declaredName, format);
  const probed = await probeVideo(o.ffprobe, o.input, format, limits, o.signal);

  await mkdir(o.workDir, { recursive: true });
  const file = path.join(o.workDir, 'normalized.mp4');
  const total = probed.durationMs;
  const r = await run(o.ffmpeg, normalizeVideoArgs(format, o.input, file, probed), {
    ...(o.signal ? { signal: o.signal } : {}),
    onStdoutLine: (line) => {
      const m = /^out_time_(?:us|ms)=(\d+)$/u.exec(line.trim());
      if (m && o.onProgress) o.onProgress(Math.min(1, Number(m[1]) / 1000 / total));
    },
  });
  fail(r, 'Ré-encodage');

  // Le fichier normalisé est revérifié comme une nouvelle importation (format imposé : MP4).
  const out = await probeVideo(o.ffprobe, file, 'mp4', {
    maxBytes: Number.MAX_SAFE_INTEGER,
    maxDurationMs: limits.maxDurationMs + 1_000,
  });
  if (out.hasAudio !== probed.hasAudio) throw reject('corrupt', 'Vidéo normalisée invalide');

  const common = ['-nostdin', '-v', 'error', '-hide_banner', '-y'];
  const poster = path.join(o.workDir, 'poster.png');
  const p = previewSize(out.width, out.height);
  const at = Math.min(1, out.durationMs / 2000);
  fail(
    await run(
      o.ffmpeg,
      [
        ...common,
        '-ss',
        at.toFixed(3),
        ...inputArgs('mp4', file),
        '-map',
        '0:v:0',
        '-frames:v',
        '1',
        '-vf',
        `scale=${p.w}:${p.h}:flags=lanczos,format=rgba`,
        '-map_metadata',
        '-1',
        '-c:v',
        'png',
        '-f',
        'image2',
        '-update',
        '1',
        poster,
      ],
      o.signal ? { signal: o.signal } : {},
    ),
    'Vignette',
  );

  let peaks: number[] | null = null;
  if (out.hasAudio) {
    // Forme d'onde : son mono 8 kHz temporaire (léger), supprimé aussitôt.
    const wav = path.join(o.workDir, 'peaks.wav');
    fail(
      await run(
        o.ffmpeg,
        [
          ...common,
          ...inputArgs('mp4', file),
          '-map',
          '0:a:0',
          '-vn',
          '-ac',
          '1',
          '-ar',
          '8000',
          '-c:a',
          'pcm_s16le',
          '-f',
          'wav',
          wav,
        ],
        o.signal ? { signal: o.signal } : {},
      ),
      'Forme d’onde',
    );
    try {
      peaks = await wavPeaks(wav);
    } finally {
      await rm(wav, { force: true });
    }
  }
  const outStat = await stat(file);
  return {
    sourceFormat: format,
    file,
    fileSha256: await sha256Stream(file),
    sizeBytes: outStat.size,
    width: out.width,
    height: out.height,
    durationMs: out.durationMs,
    hasAudio: out.hasAudio,
    poster,
    peaks,
  };
}
