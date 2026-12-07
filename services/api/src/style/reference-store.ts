/**
 * Stockage GÉRÉ des vidéos de référence téléversées (`storage/style-references/`).
 *
 *  - Réception en flux : les octets vont directement sur le disque, jamais entièrement en
 *    mémoire (fichiers de plusieurs Go). Taille annoncée obligatoire, vérifiée AVANT d'écrire
 *    (plafond `STYLE_REFERENCE_MAX_MB`, espace libre) puis PENDANT la réception (un corps plus
 *    long que l'annonce est coupé) et à la fin (un corps tronqué est refusé).
 *  - Fichier reçu dans `incoming/` (nom aléatoire) puis déplacé atomiquement à sa place
 *    définitive ; un envoi interrompu ou refusé ne laisse rien derrière lui.
 *  - Aucun chemin ne vient du client : seul le NOM affiché est reçu (sans séparateur), et son
 *    extension n'est qu'un premier filtre (la sonde FFprobe tranche ensuite).
 *  - Les fichiers d'origine de l'utilisateur ne sont jamais touchés : le navigateur envoie une
 *    copie de leurs octets.
 */
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { runProcess } from '@acs/media';
import { AppError } from '@acs/shared';
import { toAbs } from '../storage/paths';

/** Marge d'espace disque laissée libre après une copie (base, caches, rendus). */
export const DISK_MARGIN_BYTES = 512 * 1024 * 1024;
const INCOMING_MAX_AGE_MS = 24 * 3600 * 1000;

export const SUBDIR = 'style-references';

/** Nom AFFICHÉ d'un fichier téléversé : jamais un chemin. */
export function checkUploadName(name: unknown, extensions: readonly string[]): string {
  if (typeof name !== 'string') throw new AppError('VALIDATION_FAILED', 'Nom de fichier manquant');
  const n = name.trim();
  if (
    !n ||
    n.length > 200 ||
    /[\\/]/u.test(n) ||
    [...n].some((c) => c.charCodeAt(0) < 32) ||
    n === '.' ||
    n === '..'
  ) {
    throw new AppError('VALIDATION_FAILED', 'Nom de fichier invalide');
  }
  const ext = path.extname(n).toLowerCase();
  if (!extensions.includes(ext)) {
    throw new AppError(
      'MEDIA_UNSUPPORTED',
      `Format non pris en charge (${ext || 'sans extension'}) : ${extensions.join(', ')} attendus`,
    );
  }
  return n;
}

const mb = (b: number) => `${Math.round(b / 1024 / 1024).toLocaleString('fr-FR')} Mo`;

export interface Received {
  /** Fichier reçu (dans `incoming/`), à adopter ou supprimer. */
  file: string;
  sizeBytes: number;
}

export class ReferenceStore {
  readonly dir: string;
  private readonly incoming: string;

  constructor(
    private readonly storageRoot: string,
    private readonly ffmpeg: string,
    readonly maxBytes: number,
  ) {
    this.dir = path.join(storageRoot, SUBDIR);
    this.incoming = path.join(this.dir, 'incoming');
  }

  abs(rel: string): string {
    return toAbs(this.storageRoot, rel);
  }

  async freeBytes(): Promise<number | null> {
    return statfs(this.storageRoot).then(
      (s) => s.bavail * s.bsize,
      () => null,
    );
  }

  /** Refus explicite si la copie ne laisserait pas la marge de sécurité. */
  async assertSpace(neededBytes: number) {
    const free = await this.freeBytes();
    if (free !== null && free < neededBytes + DISK_MARGIN_BYTES) {
      throw new AppError(
        'DISK_SPACE_LOW',
        `Espace disque insuffisant : ${mb(neededBytes)} nécessaires (plus ${mb(DISK_MARGIN_BYTES)} de marge), ${mb(free)} libres`,
        { details: { neededBytes, freeBytes: free, marginBytes: DISK_MARGIN_BYTES } },
      );
    }
  }

  /** Reçoit un corps en flux dans `incoming/` (voir l'en-tête du module). */
  async receive(
    stream: Readable,
    declaredBytes: number | undefined,
    ext: string,
    signal?: AbortSignal,
  ): Promise<Received> {
    const drain = () => {
      stream.resume();
    };
    if (declaredBytes === undefined || !Number.isSafeInteger(declaredBytes) || declaredBytes < 0) {
      drain();
      throw new AppError('VALIDATION_FAILED', 'Taille du fichier inconnue (Content-Length requis)');
    }
    if (declaredBytes === 0) {
      drain();
      throw new AppError('VALIDATION_FAILED', 'Fichier vide');
    }
    if (declaredBytes > this.maxBytes) {
      drain();
      throw new AppError(
        'FILE_TOO_LARGE',
        `Fichier trop volumineux (${mb(declaredBytes)}) : ${mb(this.maxBytes)} au plus`,
        { details: { sizeBytes: declaredBytes, maxBytes: this.maxBytes } },
      );
    }
    try {
      await this.assertSpace(declaredBytes);
    } catch (err) {
      drain();
      throw err;
    }
    await mkdir(this.incoming, { recursive: true });
    const file = path.join(this.incoming, `${randomUUID()}${ext}`);
    let size = 0;
    const max = declaredBytes;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        size += chunk.length;
        if (size > max) {
          cb(new AppError('VALIDATION_FAILED', 'Le fichier reçu dépasse la taille annoncée'));
          return;
        }
        cb(null, chunk);
      },
    });
    try {
      await pipeline(stream, meter, createWriteStream(file, { flags: 'wx' }), {
        ...(signal ? { signal } : {}),
      });
      if (size !== declaredBytes) {
        throw new AppError(
          'VALIDATION_FAILED',
          'Réception du fichier interrompue (fichier incomplet)',
        );
      }
      return { file, sizeBytes: size };
    } catch (err) {
      await rm(file, { force: true });
      if (err instanceof AppError) throw err;
      throw new AppError('VALIDATION_FAILED', 'Réception du fichier interrompue', { cause: err });
    }
  }

  /** Déplace un fichier reçu à sa place définitive ; renvoie son chemin RELATIF au stockage. */
  async adopt(file: string, id: string, role: string, ext: string): Promise<string> {
    if (!/^[a-z0-9-]{1,32}$/u.test(role) || !/^\.[a-z0-9]{1,8}$/u.test(ext)) {
      throw new AppError('VALIDATION_FAILED', 'Nom de copie invalide');
    }
    const rel = `${SUBDIR}/${id.slice(0, 2)}/${id}-${role}${ext}`;
    const abs = this.abs(rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await rename(file, abs);
    return rel;
  }

  /**
   * Extrait [startMs, endMs[ d'un fichier reçu SANS ré-encodage (copie des flux : rapide, sans
   * perte ; le début est calé sur l'image clé précédente). Le fichier complet est ensuite
   * supprimé par l'appelant : seul l'extrait occupe le disque.
   */
  async excerpt(input: string, startMs: number, endMs: number, signal?: AbortSignal) {
    const ext = path.extname(input);
    const out = path.join(this.incoming, `${randomUUID()}${ext}`);
    const r = await runProcess(
      this.ffmpeg,
      [
        ...['-v', 'error', '-nostdin', '-y'],
        ...['-ss', (startMs / 1000).toFixed(3), '-i', input],
        ...['-t', ((endMs - startMs) / 1000).toFixed(3)],
        ...['-map', '0:v?', '-map', '0:a', '-c', 'copy', '-avoid_negative_ts', 'make_zero'],
        out,
      ],
      signal ? { signal } : {},
    );
    if (r.aborted || r.exitCode !== 0) {
      await rm(out, { force: true });
      if (r.aborted) throw new AppError('CANCELLED', 'Extraction annulée');
      throw new AppError(
        'MEDIA_UNSUPPORTED',
        'Impossible d’extraire ce passage de la vidéo brute',
        {
          details: { stderr: r.stderrTail.slice(-500) },
        },
      );
    }
    return { file: out, sizeBytes: (await stat(out)).size };
  }

  async remove(rel: string | null) {
    if (rel) await rm(this.abs(rel), { force: true });
  }

  async discard(file: string) {
    await rm(file, { force: true });
  }

  /** Envois interrompus par un arrêt brutal : nettoyés au démarrage (plus de 24 h). */
  async cleanupIncoming(now = Date.now()): Promise<number> {
    let removed = 0;
    const names = await readdir(this.incoming).catch(() => [] as string[]);
    for (const n of names) {
      const f = path.join(this.incoming, n);
      const st = await stat(f).catch(() => null);
      if (st && now - st.mtimeMs > INCOMING_MAX_AGE_MS) {
        await rm(f, { force: true, recursive: true });
        removed++;
      }
    }
    return removed;
  }
}
