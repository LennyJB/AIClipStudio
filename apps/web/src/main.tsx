import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyTheme, readTheme } from './app/theme';
import './ui/theme.css';
import './ui/components.css';
import './styles.css';
import './app/shell.css';

// Thème appliqué avant le premier affichage (aucun flash clair/sombre).
applyTheme(readTheme());

const root = document.getElementById('root');
if (!root) throw new Error('Élément #root introuvable');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
