/**
 * Tableau de bord : où en est le travail, uniquement à partir des données réelles du serveur
 * (enregistrements, file des traitements, propositions). Aucune statistique inventée.
 */
import { useEffect, useState } from 'react';
import { reviewApi, type Recording, type ReviewList } from '../api';
import { useHealth, useJobs, useRecordings } from '../app/data';
import { href } from '../app/router';
import { StepMarker } from '../app/Stepper';
import { STEP_STATE_LABELS } from '../app/workflow';
import { nextStep, useActiveWorkflow } from '../app/WorkflowContext';
import { ImportRecordings } from '../components/ImportRecordings';
import { JOB_TYPE_LABELS } from '../components/JobsCenter';
import { STATE_LABELS } from '../components/ProposalDetail';
import { formatDate } from '../components/Recordings';
import { formatDuration } from '../format';
import {
  Badge,
  ButtonLink,
  Callout,
  EmptyState,
  Panel,
  ProgressBar,
  Skeleton,
  type Tone,
} from '../ui/components';
import { PageHeader } from './PageHeader';

const REVIEW_TONES: Record<string, Tone> = {
  to_review: 'accent',
  accepted: 'ok',
  rejected: 'danger',
  already_reviewed: 'neutral',
  merged: 'neutral',
};

function ResumePanel() {
  const { recording, steps } = useActiveWorkflow();
  if (!recording) {
    return (
      <Panel title="Reprendre" icon="film">
        <EmptyState icon="film" title="Aucun enregistrement ouvert">
          Ouvrez un enregistrement depuis la liste pour suivre ses étapes ici.
        </EmptyState>
      </Panel>
    );
  }
  const next = nextStep(steps);
  return (
    <Panel
      title="Reprendre"
      subtitle={recording.fileName}
      icon="film"
      actions={
        <ButtonLink size="sm" href={href.recording(recording.id)} icon="arrowRight">
          Ouvrir
        </ButtonLink>
      }
    >
      {!steps && <Skeleton lines={3} />}
      {steps && (
        <>
          <ol className="mini-steps" aria-label="Étapes">
            {steps.map((s, i) => (
              <li
                key={s.key}
                title={`${s.label} — ${STEP_STATE_LABELS[s.state]}${s.detail ? ` : ${s.detail}` : ''}`}
              >
                <a href={href.recording(recording.id, s.route)}>
                  <StepMarker step={s} index={i} />
                  <span className="mini-step-label">{s.label}</span>
                </a>
              </li>
            ))}
          </ol>
          {next ? (
            <div className="next-step">
              <div>
                <span className="small muted">Prochaine étape</span>
                <strong>{next.label}</strong>
                {next.detail && <span className="small muted">{next.detail}</span>}
              </div>
              <ButtonLink
                variant="primary"
                icon="arrowRight"
                href={href.recording(recording.id, next.route)}
              >
                Continuer
              </ButtonLink>
            </div>
          ) : (
            <Callout tone="ok">Toutes les étapes disponibles sont terminées.</Callout>
          )}
        </>
      )}
    </Panel>
  );
}

function JobsPanel() {
  const { active, failed, reachable } = useJobs();
  return (
    <Panel
      title="Traitements en cours"
      icon="activity"
      actions={
        <ButtonLink size="sm" variant="ghost" href={href.jobs()}>
          Tout voir
        </ButtonLink>
      }
    >
      {!reachable && (
        <Callout tone="danger" role="alert">
          Serveur injoignable : état des traitements inconnu.
        </Callout>
      )}
      {reachable && active.length === 0 && <p className="muted">Aucun traitement en cours.</p>}
      <ul className="job-mini-list">
        {active.slice(0, 5).map((j) => (
          <li key={j.id}>
            <div className="job-mini-line">
              <strong>{JOB_TYPE_LABELS[j.type] ?? j.type}</strong>
              <span className="small muted">
                {j.status === 'queued' ? 'en attente' : `${Math.round(j.progress * 100)} %`}
              </span>
            </div>
            {j.fileName && <span className="small muted ellipsis">{j.fileName}</span>}
            <ProgressBar
              value={j.status === 'queued' ? null : j.progress}
              label={JOB_TYPE_LABELS[j.type] ?? j.type}
            />
          </li>
        ))}
      </ul>
      {failed > 0 && (
        <p className="small">
          <Badge tone="warn" dot>
            {failed} traitement(s) échoué(s) ou interrompu(s)
          </Badge>{' '}
          <a href={href.jobs()}>Reprendre depuis « Traitements »</a>
        </p>
      )}
    </Panel>
  );
}

function RecentImports({ recordings }: { recordings: Recording[] }) {
  return (
    <Panel
      title="Derniers imports"
      icon="upload"
      flush
      actions={
        <ButtonLink size="sm" variant="ghost" href={href.recordings()}>
          Tous les enregistrements
        </ButtonLink>
      }
    >
      <ul className="row-list">
        {recordings.slice(0, 5).map((r) => (
          <li key={r.id}>
            <a href={href.recording(r.id)}>
              <span className="row-list-main ellipsis">{r.fileName}</span>
              <span className="small muted nowrap">
                {formatDuration(r.durationSec === null ? null : r.durationSec * 1000)} ·{' '}
                {formatDate(r.createdAt)}
              </span>
              {r.health?.status === 'degraded' && (
                <Badge tone="danger" dot>
                  Partiel
                </Badge>
              )}
            </a>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function RecentProposals() {
  const { recording } = useActiveWorkflow();
  const { generation } = useJobs();
  const [list, setList] = useState<ReviewList | null | 'error'>(null);
  const id = recording?.id ?? null;
  useEffect(() => {
    if (!id) return;
    let alive = true;
    reviewApi.list(id).then(
      (l) => alive && setList(l),
      () => alive && setList('error'),
    );
    return () => {
      alive = false;
    };
  }, [id, generation]);
  if (!recording) return null;
  const items = list && list !== 'error' ? list.items.slice(0, 5) : [];
  return (
    <Panel
      title="Dernières propositions de clips"
      subtitle={recording.fileName}
      icon="review"
      flush
      actions={
        <ButtonLink size="sm" variant="ghost" href={href.recording(recording.id, 'revue')}>
          Revue
        </ButtonLink>
      }
    >
      {list === null && (
        <div className="panel-pad">
          <Skeleton lines={3} />
        </div>
      )}
      {list === 'error' && <p className="muted panel-pad">Propositions indisponibles.</p>}
      {list && list !== 'error' && items.length === 0 && (
        <p className="muted panel-pad">Aucune proposition pour cet enregistrement.</p>
      )}
      <ul className="row-list">
        {items.map((i) => (
          <li key={i.proposal.id}>
            <a href={href.recording(recording.id, 'revue')}>
              <span className="row-list-main ellipsis">{i.proposal.title}</span>
              <span className="small muted nowrap">
                {formatDuration(i.proposal.srcEndMs - i.proposal.srcStartMs)}
              </span>
              <Badge tone={REVIEW_TONES[i.state] ?? 'neutral'}>
                {STATE_LABELS[i.state] ?? i.state}
              </Badge>
            </a>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function ServerPanel() {
  const health = useHealth();
  return (
    <Panel title="Serveur" icon="server">
      {health.kind === 'loading' && <Skeleton lines={2} />}
      {health.kind === 'error' && (
        <Callout tone="danger" role="alert" title="Serveur injoignable">
          {health.message}
        </Callout>
      )}
      {health.kind === 'ok' && (
        <div className="badge-row">
          <Badge tone={health.health.status === 'ok' ? 'ok' : 'warn'} dot>
            API {health.health.status} · v{health.health.version}
          </Badge>
          <Badge tone="neutral">Base : {health.health.database}</Badge>
          <Badge tone={health.health.claudeConfigured ? 'accent' : 'neutral'}>
            Claude API : {health.health.claudeConfigured ? 'clé configurée' : 'clé absente'}
          </Badge>
        </div>
      )}
      <div className="shortcuts">
        <ButtonLink size="sm" href={href.recordings()} icon="film">
          Enregistrements
        </ButtonLink>
        <ButtonLink size="sm" href={href.profiles()} icon="sliders">
          Profils de montage
        </ButtonLink>
        <ButtonLink size="sm" href={href.library()} icon="image">
          Bibliothèque
        </ButtonLink>
        <ButtonLink size="sm" href={href.settings()} icon="settings">
          Paramètres
        </ButtonLink>
      </div>
    </Panel>
  );
}

export function Dashboard() {
  const { recordings, error, upsert, setActiveId } = useRecordings();
  return (
    <div className="page">
      <PageHeader
        title="Tableau de bord"
        description="Votre travail en cours, les traitements du serveur et les dernières propositions."
      />
      {error && (
        <Callout tone="danger" role="alert" title="Enregistrements indisponibles">
          {error}
        </Callout>
      )}
      {recordings === null && !error && <Skeleton lines={6} />}
      {recordings?.length === 0 && (
        <Panel>
          <EmptyState
            icon="upload"
            title="Importez votre première vidéo"
            action={
              <ImportRecordings
                onImported={(r) => {
                  upsert(r);
                  setActiveId(r.id);
                }}
              />
            }
          >
            Choisissez une ou plusieurs vidéos dans l’explorateur : elles sont seulement lues,
            jamais copiées ni modifiées.
          </EmptyState>
        </Panel>
      )}
      {recordings && recordings.length > 0 && (
        <div className="dashboard-grid">
          <ResumePanel />
          <JobsPanel />
          <RecentImports recordings={recordings} />
          <RecentProposals />
          <ServerPanel />
        </div>
      )}
      {recordings?.length === 0 && (
        <div className="dashboard-grid">
          <JobsPanel />
          <ServerPanel />
        </div>
      )}
    </div>
  );
}
