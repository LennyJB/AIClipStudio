/**
 * Thème d'affichage : sombre par défaut, clair au choix dans les paramètres. Préférence de ce
 * navigateur seulement (aucune donnée serveur).
 */
import { useCallback, useState } from 'react';

export type ThemeName = 'dark' | 'light';
const KEY = 'acs.theme';

export function readTheme(): ThemeName {
  try {
    return window.localStorage.getItem(KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyTheme(t: ThemeName) {
  if (t === 'light') document.documentElement.dataset.theme = 'light';
  else delete document.documentElement.dataset.theme;
}

export function useTheme() {
  const [theme, setState] = useState<ThemeName>(readTheme);
  const setTheme = useCallback((t: ThemeName) => {
    setState(t);
    applyTheme(t);
    try {
      window.localStorage.setItem(KEY, t);
    } catch {
      // préférence non mémorisée
    }
  }, []);
  return [theme, setTheme] as const;
}
