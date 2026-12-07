/**
 * Téléversement d'un fichier choisi dans le navigateur, avec progression.
 *
 * `XMLHttpRequest` (et non `fetch`) : c'est la seule API du navigateur qui rapporte la
 * progression de l'ENVOI. Le fichier est transmis tel quel (`application/octet-stream`) : le
 * navigateur le lit par morceaux depuis le disque, jamais entièrement en mémoire. Le fichier
 * d'origine n'est jamais modifié.
 */
import { ApiError } from '../api';

export interface UploadProgress {
  loaded: number;
  total: number;
}

export function uploadFile<T>(
  url: string,
  file: Blob,
  opts: {
    method?: 'POST' | 'PUT';
    onProgress?: (p: UploadProgress) => void;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(opts.method ?? 'POST', url);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.responseType = 'text';
    xhr.upload.onprogress = (e) => {
      opts.onProgress?.({ loaded: e.loaded, total: e.lengthComputable ? e.total : file.size });
    };
    xhr.onload = () => {
      type Body = { error?: { message?: string; code?: string; details?: unknown } } | null;
      const parse = (): Body => {
        try {
          return xhr.responseText ? (JSON.parse(xhr.responseText) as Body) : null;
        } catch {
          return null;
        }
      };
      const body = parse();
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(body as T);
        return;
      }
      reject(
        new ApiError(
          body?.error?.message ?? `Erreur HTTP ${xhr.status}`,
          xhr.status,
          body?.error?.code ?? null,
          body?.error?.details,
        ),
      );
    };
    xhr.onerror = () =>
      reject(new ApiError('Connexion au serveur interrompue pendant l’envoi', 0, null, null));
    xhr.onabort = () => reject(new ApiError('Envoi annulé', 0, 'CANCELLED', null));
    if (opts.signal) {
      if (opts.signal.aborted) {
        reject(new ApiError('Envoi annulé', 0, 'CANCELLED', null));
        return;
      }
      opts.signal.addEventListener('abort', () => xhr.abort(), { once: true });
    }
    xhr.send(file);
  });
}

/** Taille lisible (Mo / Go, en français). */
export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n === 0) return '0 Ko';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024)).toLocaleString('fr-FR')} Ko`;
  if (n < 1024 ** 3) return `${Math.round(n / 1024 / 1024).toLocaleString('fr-FR')} Mo`;
  return `${(n / 1024 ** 3).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Go`;
}

/** « 1:02:03 », « 12:05 » ou « 45 » (secondes) → millisecondes ; null si invalide. */
export function parseTimecode(text: string): number | null {
  const t = text.trim();
  if (!/^\d+(:\d{1,2}){0,2}$/u.test(t)) return null;
  const parts = t.split(':').map(Number);
  if (parts.slice(1).some((p) => p >= 60)) return null;
  const sec = parts.reduce((acc, p) => acc * 60 + p, 0);
  return sec * 1000;
}

/** Millisecondes → « h:mm:ss » ou « m:ss ». */
export function formatTimecode(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** Contrôle côté navigateur (le serveur revérifie tout) : format et taille. */
export function checkFile(
  file: { name: string; size: number },
  extensions: readonly string[],
  maxBytes: number | null,
): string | null {
  const dot = file.name.lastIndexOf('.');
  const ext = dot >= 0 ? file.name.slice(dot).toLowerCase() : '';
  if (!extensions.includes(ext)) {
    return `Format non pris en charge (${ext || 'sans extension'}) : ${extensions
      .map((e) => e.slice(1).toUpperCase())
      .join(', ')} attendus`;
  }
  if (file.size === 0) return 'Fichier vide';
  if (maxBytes !== null && file.size > maxBytes) {
    return `Trop volumineux : ${formatBytes(file.size)} (${formatBytes(maxBytes)} au plus)`;
  }
  return null;
}
