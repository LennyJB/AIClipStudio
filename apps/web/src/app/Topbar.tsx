/**
 * Barre supérieure : où l'on est, l'enregistrement ouvert, les traitements en cours (file réelle
 * du serveur) et l'état du serveur. Rien n'y déclenche de traitement.
 */
import { useEffect, useRef, useState } from 'react';
import { JOB_TYPE_LABELS } from '../components/JobsCenter';
import { Badge, IconButton, ProgressBar } from '../ui/components';
import { Icon } from '../ui/Icon';
import { useHealth, useJobs } from './data';
import { href, navigate, type Route } from './router';
import { useActiveWorkflow } from './WorkflowContext';

export const STEP_TITLES: Record<string, string> = {
  apercu: 'Vue d’ensemble',
  pistes: 'Pistes audio',
  transcription: 'Transcription',
  contenu: 'Détection du contenu',
  analyse: 'Analyse éditoriale',
  revue: 'Revue des clips',
  montage: 'Montage et export',
};

export function routeTitle(route: Route): string {
  switch (route.page) {
    case 'dashboard':
      return 'Tableau de bord';
    case 'recordings':
      return 'Enregistrements';
    case 'recording':
      return STEP_TITLES[route.step]!;
    case 'editor':
      return 'Éditeur de montage';
    case 'profiles':
      return 'Profils de montage';
    case 'library':
      return 'Bibliothèque';
    case 'jobs':
      return 'Traitements';
    case 'settings':
      return 'Paramètres';
    default:
      return 'Page introuvable';
  }
}

function JobsIndicator() {
  const { active, failed, reachable } = useJobs();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (
        e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)
      )
        setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  const running = active.length;
  return (
    <div className="jobs-indicator" ref={ref}>
      <button
        type="button"
        className={`topbar-chip${running ? ' busy' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="jobs-indicator"
      >
        {running ? (
          <span className="chip-spin" aria-hidden="true" />
        ) : (
          <Icon name="activity" size={15} />
        )}
        <span>
          {!reachable
            ? 'Traitements : serveur injoignable'
            : running
              ? `${running} traitement${running > 1 ? 's' : ''} en cours`
              : 'Aucun traitement en cours'}
        </span>
        {failed > 0 && (
          <Badge tone="warn" dot>
            {failed} à reprendre
          </Badge>
        )}
      </button>
      {open && (
        <div className="popover jobs-popover" role="dialog" aria-label="Traitements en cours">
          {running === 0 && <p className="muted small">Aucun traitement en cours.</p>}
          <ul>
            {active.slice(0, 6).map((j) => (
              <li key={j.id}>
                <div className="jobs-popover-line">
                  <strong>{JOB_TYPE_LABELS[j.type] ?? j.type}</strong>
                  <span className="muted small">
                    {j.status === 'queued' ? 'en attente' : `${Math.round(j.progress * 100)} %`}
                  </span>
                </div>
                {j.fileName && <span className="muted small ellipsis">{j.fileName}</span>}
                <ProgressBar
                  value={j.status === 'queued' ? null : j.progress}
                  label={JOB_TYPE_LABELS[j.type] ?? j.type}
                />
              </li>
            ))}
          </ul>
          <p className="small muted">
            Les traitements continuent côté serveur, quel que soit l’écran affiché.
          </p>
          <a className="btn btn-secondary btn-sm" href={href.jobs()} onClick={() => setOpen(false)}>
            Tous les traitements
          </a>
        </div>
      )}
    </div>
  );
}

function ServerStatus() {
  const health = useHealth();
  if (health.kind === 'loading') return null;
  if (health.kind === 'error') {
    return (
      <Badge tone="danger" dot>
        Serveur injoignable
      </Badge>
    );
  }
  return (
    <span
      className="server-status"
      title={`API v${health.health.version} · base ${health.health.database}`}
    >
      <Badge tone={health.health.status === 'ok' ? 'ok' : 'warn'} dot>
        Serveur
      </Badge>
      <Badge tone={health.health.claudeConfigured ? 'accent' : 'neutral'}>
        {health.health.claudeConfigured ? 'Claude configuré' : 'Claude non configuré'}
      </Badge>
    </span>
  );
}

export function Topbar({ route, onMenu }: { route: Route; onMenu: () => void }) {
  const { recording } = useActiveWorkflow();
  const inRecording = route.page === 'recording' || route.page === 'editor';
  return (
    <header className="topbar">
      <IconButton
        icon="panelLeft"
        label="Afficher ou masquer la navigation"
        className="topbar-menu"
        onClick={onMenu}
      />
      <div className="topbar-title">
        {inRecording && recording && (
          <>
            <a className="crumb" href={href.recording(recording.id)} title={recording.fileName}>
              {recording.fileName}
            </a>
            <Icon name="chevronRight" size={14} className="crumb-sep" />
          </>
        )}
        <h1>{routeTitle(route)}</h1>
      </div>
      <div className="topbar-actions">
        {!inRecording && recording && (
          <a
            className="topbar-chip recording-chip"
            href={href.recording(recording.id)}
            title="Enregistrement ouvert"
          >
            <Icon name="film" size={15} />
            <span className="ellipsis">{recording.fileName}</span>
          </a>
        )}
        <JobsIndicator />
        <ServerStatus />
        <IconButton icon="settings" label="Paramètres" onClick={() => navigate(href.settings())} />
      </div>
    </header>
  );
}
