/**
 * Coquille de l'application : barre latérale, barre supérieure et zone centrale pleine largeur.
 * Dans l'éditeur, la navigation se replie pour laisser toute la place au montage.
 */
import { useState, type ReactNode } from 'react';
import { usePersistentState } from '../ui/components';
import type { Route } from './router';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';

const narrowScreen = () => typeof window !== 'undefined' && window.innerWidth < 1100;

export function Shell({ route, children }: { route: Route; children: ReactNode }) {
  const [collapsed, setCollapsed] = usePersistentState('acs.sidebarCollapsed', narrowScreen());
  // Éditeur : barre repliée par défaut, sans changer la préférence des autres écrans.
  const [editorOpen, setEditorOpen] = useState(false);
  const editor = route.page === 'editor';
  const isCollapsed = editor ? !editorOpen : collapsed;
  const toggle = () => (editor ? setEditorOpen((o) => !o) : setCollapsed(!collapsed));
  return (
    <div
      className={`shell${isCollapsed ? ' sidebar-collapsed' : ''}${editor ? ' editor-mode' : ''}`}
    >
      <a className="skip-link" href="#contenu">
        Aller au contenu
      </a>
      <Sidebar route={route} collapsed={isCollapsed} onToggle={toggle} />
      <div className="shell-body">
        <Topbar route={route} onMenu={toggle} />
        <main id="contenu" className={`shell-main${editor ? ' full-bleed' : ''}`} tabIndex={-1}>
          {children}
        </main>
      </div>
    </div>
  );
}
