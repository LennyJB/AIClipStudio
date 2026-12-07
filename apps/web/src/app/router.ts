/**
 * Navigation par l'adresse (`#/…`) : un rechargement retrouve le même écran, les liens
 * s'ouvrent dans un nouvel onglet, et changer d'écran ne touche jamais aux traitements (ils
 * vivent côté serveur). Aucune bibliothèque de routage : quelques écrans, un seul format.
 */
import { useEffect, useState } from 'react';

/** Étapes d'un enregistrement, dans l'ordre du parcours (l'export est dans « montage »). */
export const RECORDING_STEPS = [
  'apercu',
  'pistes',
  'transcription',
  'contenu',
  'analyse',
  'revue',
  'montage',
] as const;
export type RecordingStep = (typeof RECORDING_STEPS)[number];

export type Route =
  | { page: 'dashboard' }
  | { page: 'recordings' }
  | { page: 'recording'; id: string; step: RecordingStep }
  | { page: 'editor'; projectId: string }
  | { page: 'profiles' }
  | { page: 'library' }
  | { page: 'jobs' }
  | { page: 'settings' }
  | { page: 'notfound' };

const ID = '[A-Za-z0-9_-]{1,100}';

export function parseRoute(hash: string): Route {
  const h = hash.replace(/^#/u, '').replace(/\/+$/u, '');
  if (h === '' || h === '/') return { page: 'dashboard' };
  let m = new RegExp(`^/editeur/(${ID})$`, 'u').exec(h);
  if (m) return { page: 'editor', projectId: m[1]! };
  if (h === '/enregistrements') return { page: 'recordings' };
  m = new RegExp(`^/enregistrements/(${ID})(?:/([a-z]+))?$`, 'u').exec(h);
  if (m) {
    const step = (m[2] ?? 'apercu') as RecordingStep;
    if (!RECORDING_STEPS.includes(step)) return { page: 'notfound' };
    return { page: 'recording', id: m[1]!, step };
  }
  const simple: Record<string, Route> = {
    '/profils': { page: 'profiles' },
    '/bibliotheque': { page: 'library' },
    '/traitements': { page: 'jobs' },
    '/parametres': { page: 'settings' },
  };
  return simple[h] ?? { page: 'notfound' };
}

export const href = {
  dashboard: () => '#/',
  recordings: () => '#/enregistrements',
  recording: (id: string, step: RecordingStep = 'apercu') =>
    step === 'apercu' ? `#/enregistrements/${id}` : `#/enregistrements/${id}/${step}`,
  editor: (projectId: string) => `#/editeur/${projectId}`,
  profiles: () => '#/profils',
  library: () => '#/bibliotheque',
  jobs: () => '#/traitements',
  settings: () => '#/parametres',
};

export function navigate(to: string) {
  if (window.location.hash !== to) window.location.hash = to;
}

export function useRoute(): Route {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const on = () => setHash(window.location.hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return parseRoute(hash);
}
