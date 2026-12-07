/**
 * Barre latérale fixe et réductible. Les écrans d'un enregistrement portent l'état réel de leur
 * étape ; sans enregistrement ouvert, ils sont visiblement indisponibles (jamais de faux écran).
 */
import type { ReactNode } from 'react';
import { Icon, type IconName } from '../ui/Icon';
import { useJobs } from './data';
import { href, type Route, type RecordingStep } from './router';
import { STEP_STATE_LABELS, type WorkflowStep } from './workflow';
import { useActiveWorkflow } from './WorkflowContext';

interface Item {
  label: string;
  icon: IconName;
  to: string | null;
  active: boolean;
  disabledReason?: string;
  status?: WorkflowStep | null;
  badge?: ReactNode;
  testid?: string;
}

const RECORDING_ITEMS: {
  label: string;
  icon: IconName;
  step: RecordingStep;
  key: WorkflowStep['key'];
}[] = [
  { label: 'Pistes audio', icon: 'tracks', step: 'pistes', key: 'pistes' },
  { label: 'Transcription', icon: 'transcript', step: 'transcription', key: 'transcription' },
  { label: 'Détection du contenu', icon: 'layers', step: 'contenu', key: 'contenu' },
  { label: 'Analyse éditoriale', icon: 'sparkles', step: 'analyse', key: 'analyse' },
  { label: 'Revue des clips', icon: 'review', step: 'revue', key: 'revue' },
  { label: 'Éditeur de montage', icon: 'scissors', step: 'montage', key: 'montage' },
];

function NavItem({ item, collapsed }: { item: Item; collapsed: boolean }) {
  const content = (
    <>
      <Icon name={item.icon} size={18} />
      <span className="nav-label">{item.label}</span>
      {item.status && (
        <span
          className={`nav-status state-${item.status.state}`}
          aria-label={STEP_STATE_LABELS[item.status.state]}
        />
      )}
      {item.badge}
    </>
  );
  const title = collapsed
    ? `${item.label}${item.disabledReason ? ` — ${item.disabledReason}` : item.status ? ` — ${STEP_STATE_LABELS[item.status.state]}` : ''}`
    : item.disabledReason;
  if (!item.to) {
    return (
      <li>
        <span className="nav-item disabled" aria-disabled="true" title={title}>
          {content}
        </span>
      </li>
    );
  }
  return (
    <li>
      <a
        className={`nav-item${item.active ? ' active' : ''}`}
        href={item.to}
        aria-current={item.active ? 'page' : undefined}
        title={title}
        data-testid={item.testid}
      >
        {content}
      </a>
    </li>
  );
}

export function Sidebar({
  route,
  collapsed,
  onToggle,
}: {
  route: Route;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { recording, steps } = useActiveWorkflow();
  const { active } = useJobs();
  const stepOf = (k: WorkflowStep['key']) => steps?.find((s) => s.key === k) ?? null;

  const general: Item[] = [
    {
      label: 'Tableau de bord',
      icon: 'dashboard',
      to: href.dashboard(),
      active: route.page === 'dashboard',
      testid: 'nav-dashboard',
    },
    {
      label: 'Enregistrements',
      icon: 'film',
      to: href.recordings(),
      active:
        route.page === 'recordings' || (route.page === 'recording' && route.step === 'apercu'),
      testid: 'nav-recordings',
    },
  ];
  const workflow: Item[] = RECORDING_ITEMS.map((i) => ({
    label: i.label,
    icon: i.icon,
    to: recording ? href.recording(recording.id, i.step) : null,
    active:
      (route.page === 'recording' && route.step === i.step) ||
      (i.step === 'montage' && route.page === 'editor'),
    ...(recording ? {} : { disabledReason: 'Ouvrez d’abord un enregistrement' }),
    status: recording ? stepOf(i.key) : null,
    testid: `nav-${i.step}`,
  }));
  const tools: Item[] = [
    {
      label: 'Profils de montage',
      icon: 'sliders',
      to: href.profiles(),
      active: route.page === 'profiles',
      testid: 'nav-profiles',
    },
    {
      label: 'Bibliothèque',
      icon: 'image',
      to: href.library(),
      active: route.page === 'library',
      testid: 'nav-library',
    },
    {
      label: 'Traitements',
      icon: 'activity',
      to: href.jobs(),
      active: route.page === 'jobs',
      testid: 'nav-jobs',
      badge:
        active.length > 0 ? (
          <span className="nav-badge" aria-label={`${active.length} en cours`}>
            {active.length}
          </span>
        ) : null,
    },
  ];

  return (
    <aside className={`sidebar${collapsed ? ' collapsed' : ''}`} aria-label="Navigation principale">
      <div className="sidebar-brand">
        <span className="brand-mark" aria-hidden="true">
          <Icon name="scissors" size={16} />
        </span>
        <span className="brand-name">AI Clip Studio</span>
      </div>
      <nav className="sidebar-nav">
        <ul>
          {general.map((i) => (
            <NavItem key={i.label} item={i} collapsed={collapsed} />
          ))}
        </ul>
        <div className="nav-section">
          <span className="nav-section-title recording-title" title={recording?.fileName}>
            {recording ? recording.fileName : 'Aucun enregistrement ouvert'}
          </span>
          <ul>
            {workflow.map((i) => (
              <NavItem key={i.label} item={i} collapsed={collapsed} />
            ))}
          </ul>
        </div>
        <div className="nav-section">
          <span className="nav-section-title">Outils</span>
          <ul>
            {tools.map((i) => (
              <NavItem key={i.label} item={i} collapsed={collapsed} />
            ))}
          </ul>
        </div>
      </nav>
      <div className="sidebar-footer">
        <ul>
          <NavItem
            collapsed={collapsed}
            item={{
              label: 'Paramètres',
              icon: 'settings',
              to: href.settings(),
              active: route.page === 'settings',
              testid: 'nav-settings',
            }}
          />
        </ul>
        <button
          type="button"
          className="sidebar-toggle"
          onClick={onToggle}
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Déplier la barre latérale' : 'Replier la barre latérale'}
          title={collapsed ? 'Déplier la barre latérale' : 'Replier la barre latérale'}
        >
          <Icon name={collapsed ? 'chevronRight' : 'chevronLeft'} size={16} />
          <span className="nav-label">Replier</span>
        </button>
      </div>
    </aside>
  );
}
