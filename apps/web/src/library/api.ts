/**
 * Bibliothèque de médias (étape 7, PR 7f ; vidéos : PR C2) : images fixes, effets sonores et
 * vidéos importés par le créateur. Toute validation est faite par le SERVEUR (signature, structure, ré-encodage) ;
 * l'interface ne fait qu'envoyer les octets et afficher le résultat. Aucun chemin n'est jamais
 * reçu ni envoyé : un média est désigné par son identifiant (empreinte).
 */
import { ApiError, getJson } from '../api';
import { uploadFile, type UploadProgress } from '../style/upload';

export type AssetRights = 'own' | 'licensed' | 'public_domain';

export type AssetKind = 'image' | 'audio' | 'video';

export interface AssetDto {
  id: string;
  kind: AssetKind;
  sourceFormat: string;
  displayName: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  peaks: number[] | null;
  rights: AssetRights;
  rightsNote: string | null;
  createdAt: string;
  status: 'ok' | 'missing';
  /** Vidéo : a-t-elle du son ? (null : image ou son). */
  hasAudio?: boolean | null;
}

/** Vidéo en préparation (conversion en MP4 standard par le serveur, tâche de fond). */
export interface PendingImport {
  job: { id: string; status: string; progress: number };
  displayName: string;
}

export type UploadResult = { asset: AssetDto; duplicate: boolean } | { pending: PendingImport };

export const RIGHTS_LABELS: Record<AssetRights, string> = {
  own: 'Création personnelle',
  licensed: 'Sous licence (usage autorisé)',
  public_domain: 'Domaine public',
};

/** Types proposés par le sélecteur de fichiers (le serveur revérifie le CONTENU). */
export const ACCEPT =
  'image/png,image/jpeg,image/webp,image/gif,audio/wav,audio/mpeg,audio/ogg,audio/flac,audio/mp4,video/mp4,video/quicktime,video/webm,video/x-matroska,.png,.jpg,.jpeg,.webp,.gif,.wav,.mp3,.ogg,.oga,.opus,.flac,.m4a,.aac,.mp4,.m4v,.mov,.webm,.mkv';

/** Extensions des vidéos (conversion en tâche de fond côté serveur). */
export const isVideoName = (name: string) => /\.(mp4|m4v|mov|webm|mkv)$/iu.test(name);

/** Canal entre onglets : une bibliothèque modifiée ailleurs est relue. */
export const LIBRARY_CHANNEL = 'acs-library';

export function notifyLibraryChanged() {
  try {
    const c = new BroadcastChannel(LIBRARY_CHANNEL);
    c.postMessage({ type: 'changed' });
    c.close();
  } catch {
    // BroadcastChannel indisponible : les autres onglets relisent à leur prochain chargement.
  }
  window.dispatchEvent(new Event(LIBRARY_CHANNEL));
}

export const libraryApi = {
  list: (kind?: AssetKind) =>
    getJson<{ assets: AssetDto[] }>(`/api/media-assets${kind ? `?kind=${kind}` : ''}`),
  /**
   * Envoie les octets du fichier tels quels (`application/octet-stream`), avec la progression de
   * l'envoi (vidéos de plusieurs centaines de Mo). Une vidéo revient « en préparation ».
   */
  upload: async (
    file: Blob,
    o: { name: string; rights: AssetRights; rightsNote?: string },
    onProgress?: (p: UploadProgress) => void,
  ): Promise<UploadResult> => {
    const q = new URLSearchParams({ name: o.name, rights: o.rights });
    if (o.rightsNote?.trim()) q.set('rightsNote', o.rightsNote.trim());
    return uploadFile<UploadResult>(`/api/media-assets?${q.toString()}`, file, {
      ...(onProgress ? { onProgress } : {}),
    });
  },
  /** État d'une préparation de vidéo. */
  job: (id: string) =>
    getJson<{
      job: { id: string; status: string; progress: number; error: { message: string } | null };
    }>(`/api/jobs/${encodeURIComponent(id)}`),
  remove: (id: string) =>
    getJson<{ deleted: true }>(`/api/media-assets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  fileUrl: (id: string) => `/api/media-assets/${encodeURIComponent(id)}/file`,
  previewUrl: (id: string) => `/api/media-assets/${encodeURIComponent(id)}/preview`,
};

export type LibraryApi = typeof libraryApi;

/** Message lisible d'un refus du serveur (raison de l'import refusé, média utilisé…). */
export function libraryError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  return err instanceof Error ? err.message : String(err);
}

export const formatBytes = (n: number) =>
  n < 1024 * 1024
    ? `${Math.max(1, Math.round(n / 1024))} Ko`
    : `${(n / 1024 / 1024).toFixed(1)} Mo`;
