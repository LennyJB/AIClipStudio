/**
 * Espace de travail d'un enregistrement : fil des étapes (état réel) puis l'écran de l'étape.
 * Chaque écran réutilise le panneau métier existant, inchangé : changer d'étape démonte
 * l'affichage, jamais le traitement (il vit sur le serveur).
 */
import { useCallback, useState } from 'react';
import type { Recording } from '../api';
import { useJobs, useRecordings } from '../app/data';
import { href, type RecordingStep } from '../app/router';
import { Stepper } from '../app/Stepper';
import { STEP_TITLES } from '../app/Topbar';
import { STEP_STATE_LABELS } from '../app/workflow';
import { nextStep, useActiveWorkflow } from '../app/WorkflowContext';
import { AnalysisPanel } from '../components/AnalysisPanel';
import { ClaudeAnalysis } from '../components/ClaudeAnalysis';
import { ClipsPanel } from '../components/clips/ClipsPanel';
import { ContentTypesPanel } from '../components/ContentTypesPanel';
import { formatDate, RecordingHealth } from '../components/Recordings';
import { ReviewPanel } from '../components/ReviewPanel';
import { cloudProvider } from '../components/source-location';
import { TracksPanel } from '../components/TracksPanel';
import { TranscriptionPanel } from '../components/TranscriptionPanel';
import { formatBytes, formatDuration } from '../format';
import { Badge, ButtonLink, Callout, Facts, Panel, Skeleton } from '../ui/components';
import { Icon } from '../ui/Icon';
import { NotFound } from './SimplePages';

const STEP_DESCRIPTIONS: Record<RecordingStep, string> = {
  apercu: 'État du fichier et prochaine étape du parcours.',
  pistes:
    'Confirmez le rôle de chaque piste. Une piste « Tout » (son mixé) n’est jamais séparée ni réattribuée automatiquement.',
  transcription:
    'Transcription locale (faster-whisper). Elle continue sur le serveur si vous changez d’écran.',
  contenu:
    'Types de contenu détectés le long de la vidéo, à corriger à la main si besoin. Détection locale, aucun appel externe.',
  analyse:
    'Deux temps séparés : la préparation locale (gratuite, rien ne sort de votre machine), puis l’analyse avec Claude, payante, lancée uniquement par votre bouton.',
  revue:
    'Acceptez ou refusez chaque proposition. Les décisions restent modifiables et leur historique est conservé.',
  montage:
    'Un projet de clip par proposition acceptée : ouvrez l’éditeur, puis exportez. Les originaux ne sont jamais modifiés.',
};

export function RecordingWorkspace({
  recordingId,
  step,
}: {
  recordingId: string;
  step: RecordingStep;
}) {
  const { recordings, error } = useRecordings();
  const { recording: active, steps, refresh } = useActiveWorkflow();
  if (recordings === null && !error) {
    return (
      <div className="page">
        <Skeleton lines={5} />
      </div>
    );
  }
  const recording = recordings?.find((r) => r.id === recordingId) ?? null;
  if (!recording) return <NotFound what="Cet enregistrement n’existe pas ou a été retiré." />;
  // L'enregistrement devient actif juste après l'affichage (voir App) : états en attente d'ici là.
  const ready = active?.id === recording.id ? steps : null;

  return (
    <div className="page workspace">
      <div className="workspace-head">
        <div className="workspace-title">
          <h2 title={recording.fileName}>{recording.fileName}</h2>
          <span className="muted small">
            {formatDuration(recording.durationSec === null ? null : recording.durationSec * 1000)}
            {recording.sizeBytes !== undefined
              ? ` · ${formatBytes(recording.sizeBytes)}`
              : ''} · {recording.audioTracks.length} piste(s) audio · importé le{' '}
            {formatDate(recording.createdAt)}
          </span>
        </div>
        {recording.health?.status === 'degraded' && (
          <Badge tone="danger" dot>
            Fichier partiellement exploitable
          </Badge>
        )}
      </div>
      {ready ? (
        <Stepper recordingId={recording.id} steps={ready} current={step} />
      ) : (
        <div className="stepper stepper-loading" aria-hidden="true">
          <Skeleton height={48} />
        </div>
      )}
      <div className="step-intro">
        <h3>{STEP_TITLES[step]}</h3>
        <p className="muted">{STEP_DESCRIPTIONS[step]}</p>
      </div>
      <div className="page-embedded step-body">
        <StepScreen recording={recording} step={step} onChange={refresh} />
      </div>
    </div>
  );
}

function StepScreen({
  recording,
  step,
  onChange,
}: {
  recording: Recording;
  step: RecordingStep;
  onChange: () => void;
}) {
  const { upsert } = useRecordings();
  const { generation } = useJobs();
  // Décisions de la revue : relues par la liste des clips et par le fil des étapes.
  const [decisions, setDecisions] = useState(0);
  const onDecisionChanged = useCallback(() => {
    setDecisions((n) => n + 1);
    onChange();
  }, [onChange]);
  const id = recording.id;
  switch (step) {
    case 'apercu':
      return <Overview recording={recording} />;
    case 'pistes':
      return (
        <TracksPanel
          key={`tracks-${id}`}
          recording={recording}
          onRecordingChange={(u) => {
            upsert(u);
            onChange();
          }}
        />
      );
    case 'transcription':
      return <TranscriptionPanel key={id} recording={recording} />;
    case 'contenu':
      return <ContentTypesPanel key={`content-${id}`} recording={recording} />;
    case 'analyse':
      return <AnalysisScreen recording={recording} />;
    case 'revue':
      return (
        <ReviewPanel key={`review-${id}`} recordingId={id} onDecisionChanged={onDecisionChanged} />
      );
    case 'montage':
      return (
        <ClipsPanel
          key={`clips-${id}`}
          recordingId={id}
          refreshToken={decisions + generation}
          cloudProvider={cloudProvider(recording)}
        />
      );
  }
}

function AnalysisScreen({ recording }: { recording: Recording }) {
  return (
    <div className="analysis-split">
      <section className="analysis-stage" aria-labelledby="stage-local">
        <header className="stage-header">
          <span className="stage-num">1</span>
          <div>
            <h3 id="stage-local">Préparation locale</h3>
            <p className="small muted">
              Sur votre machine : choix des pistes et des passages, pseudonymisation, estimation du
              coût. Gratuit, aucun appel externe.
            </p>
          </div>
          <Badge tone="ok">
            <Icon name="lock" size={12} /> Local
          </Badge>
        </header>
        <AnalysisPanel key={`analysis-${recording.id}`} recording={recording} withClaude={false} />
      </section>
      <section className="analysis-stage stage-external" aria-labelledby="stage-claude">
        <header className="stage-header">
          <span className="stage-num">2</span>
          <div>
            <h3 id="stage-claude">Analyse avec Claude</h3>
            <p className="small muted">
              Envoie à Claude API les transcriptions autorisées par la préparation. Payant, plafonné
              par le budget que vous acceptez, et lancé uniquement par votre bouton : ouvrir cet
              écran n’appelle rien.
            </p>
          </div>
          <Badge tone="warn">
            <Icon name="external" size={12} /> Appel externe payant
          </Badge>
        </header>
        <div className="card">
          <ClaudeAnalysis key={`claude-${recording.id}`} recordingId={recording.id} />
        </div>
      </section>
    </div>
  );
}

function Overview({ recording }: { recording: Recording }) {
  const { steps } = useActiveWorkflow();
  const next = nextStep(steps);
  return (
    <div className="overview-grid">
      <Panel title="Fichier" icon="film">
        <Facts
          items={[
            {
              label: 'Durée',
              value: formatDuration(
                recording.durationSec === null ? null : recording.durationSec * 1000,
              ),
            },
            {
              label: 'Taille',
              value: recording.sizeBytes !== undefined ? formatBytes(recording.sizeBytes) : '—',
            },
            { label: 'Format', value: recording.container?.toUpperCase() ?? '—' },
            { label: 'Importé le', value: formatDate(recording.createdAt) },
          ]}
        />
        <RecordingHealth recording={recording} />
      </Panel>
      <Panel title="Parcours" icon="activity">
        {!steps && <Skeleton lines={4} />}
        {steps && (
          <>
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
                  {next.state === 'running'
                    ? 'Suivre'
                    : next.state === 'error'
                      ? 'Voir'
                      : 'Continuer'}
                </ButtonLink>
              </div>
            ) : (
              <Callout tone="ok">Toutes les étapes disponibles sont terminées.</Callout>
            )}
            <ul className="step-list">
              {steps.map((s) => (
                <li key={s.key} className={`state-${s.state}`}>
                  <a href={href.recording(recording.id, s.route)}>
                    <span className={`nav-status state-${s.state}`} aria-hidden="true" />
                    <span className="step-list-label">{s.label}</span>
                    <span className="small muted">
                      {STEP_STATE_LABELS[s.state]}
                      {s.detail ? ` · ${s.detail}` : ''}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </>
        )}
      </Panel>
    </div>
  );
}
