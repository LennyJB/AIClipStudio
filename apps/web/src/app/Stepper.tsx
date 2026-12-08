/**
 * Fil des étapes d'un enregistrement : état réel de chacune (lu sur le serveur), accès direct à
 * toutes, y compris les précédentes. Changer d'étape ne touche à aucun traitement.
 */
import { Icon, type IconName } from '../ui/Icon';
import { href, type RecordingStep } from './router';
import { STEP_STATE_LABELS, type StepState, type WorkflowStep } from './workflow';

const STATE_ICON: Record<StepState, IconName | null> = {
  done: 'check',
  running: null,
  error: 'alert',
  blocked: 'lock',
  todo: null,
  partial: 'clock',
  stopped: 'stop',
};

export function StepMarker({ step, index }: { step: WorkflowStep; index: number }) {
  const icon = STATE_ICON[step.state];
  return (
    <span className={`step-marker state-${step.state}`} aria-hidden="true">
      {step.state === 'running' ? (
        <span className="step-spin" />
      ) : icon ? (
        <Icon name={icon} size={13} />
      ) : (
        index + 1
      )}
    </span>
  );
}

export function Stepper({
  recordingId,
  steps,
  current,
}: {
  recordingId: string;
  steps: WorkflowStep[];
  current: RecordingStep;
}) {
  return (
    <nav className="stepper" aria-label="Étapes de l’enregistrement">
      <ol>
        {steps.map((s, i) => {
          // « Monter » et « Exporter » partagent l'écran des clips : seule la première est marquée.
          const here = s.route === current && steps.findIndex((x) => x.route === current) === i;
          return (
            <li key={s.key} className={`step state-${s.state}${here ? ' current' : ''}`}>
              <a
                href={href.recording(recordingId, s.route)}
                aria-current={here ? 'step' : undefined}
                title={`${s.label} — ${STEP_STATE_LABELS[s.state]}${s.detail ? ` : ${s.detail}` : ''}`}
                data-testid={`step-${s.key}`}
                data-state={s.state}
              >
                <StepMarker step={s} index={i} />
                <span className="step-text">
                  <span className="step-label">{s.label}</span>
                  <span className="step-detail">
                    {STEP_STATE_LABELS[s.state]}
                    {s.progress !== null && s.state === 'running'
                      ? ` · ${Math.round(s.progress * 100)} %`
                      : ''}
                  </span>
                </span>
              </a>
              {s.state === 'running' && s.progress !== null && (
                <span
                  className="step-progress"
                  style={{ width: `${Math.round(s.progress * 100)}%` }}
                />
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
