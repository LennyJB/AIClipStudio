import type { Recording } from '../api';

const PROVIDERS: Record<string, string> = {
  google_drive: 'Google Drive',
  onedrive: 'OneDrive',
  dropbox: 'Dropbox',
  icloud: 'iCloud Drive',
};

/** Nom du service en ligne qui synchronise l'original, ou null s'il est sur un disque local. */
export function cloudProvider(r: Pick<Recording, 'sourceLocation'>): string | null {
  const loc = r.sourceLocation;
  if (!loc || loc.kind !== 'cloud_sync') return null;
  return loc.provider ? (PROVIDERS[loc.provider] ?? 'un service en ligne') : 'un service en ligne';
}

/**
 * Avertissement pour un original stocké dans un dossier synchronisé. Conditionnel : l'application
 * ne peut pas savoir si le fichier est déjà disponible hors connexion (Google Drive ne l'indique
 * pas à Windows).
 */
export function cloudWarning(r: Pick<Recording, 'sourceLocation'>): string | null {
  const p = cloudProvider(r);
  if (!p) return null;
  return (
    `Original sur ${p} : s’il n’est pas « disponible hors connexion », chaque vérification, ` +
    `aperçu, export ou ouverture de l’éditeur attend son téléchargement (plusieurs minutes pour ` +
    `un enregistrement de plusieurs Go). Clic droit sur le fichier dans l’Explorateur → ${p} → ` +
    `Disponible hors connexion.`
  );
}

/** Délai au-delà duquel une lecture de l'original est signalée comme lente. */
export const SLOW_SOURCE_MS = 8_000;
