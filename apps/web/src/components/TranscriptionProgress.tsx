import type { Job, TranscriptionProgressDetail } from '../api';
import { formatDuration, JOB_STATUS_LABELS, ROLE_LABELS } from '../format';

const STAGE_LABELS: Record<TranscriptionProgressDetail['stage'], string> = {
  audio: 'Préparation de l’audio (WAV 16 kHz)',
  model: 'Chargement du modèle',
  transcribe: 'Transcription',
  done: 'Terminée',
};

/**
 * Périphérique RÉELLEMENT utilisé, tel que confirmé par le worker. « GPU » n'est jamais affiché
 * parce qu'une carte est détectée : seulement après une inférence réussie sur CUDA.
 */
export function deviceLabel(d: TranscriptionProgressDetail): string {
  if (!d.device) return 'en attente du chargement du modèle';
  const ct = d.computeType ? `, ${d.computeType}` : '';
  if (d.device === 'cuda') return `GPU (CUDA${ct})`;
  return d.fallbackReason ? `CPU${ct} — repli après échec CUDA` : `CPU${ct}`;
}

interface Props {
  job: Job;
  /** Rôle d'une piste (pour l'affichage). */
  roleOf: (audioIndex: number) => string;
  onCancel?: () => void;
  cancelling?: boolean;
}

/**
 * Progression d'une transcription, entièrement relue depuis le serveur (persistée avec le
 * traitement) : elle survit à un rechargement de la page et n'est jamais simulée.
 */
export function TranscriptionProgress({ job, roleOf, onCancel, cancelling = false }: Props) {
  const d = job.progressDetail ?? null;
  const active = job.status === 'queued' || job.status === 'running';
  const pct = Math.round(job.progress * 100);
  return (
    <div className="progress-panel" role="status" aria-label="Progression de la transcription">
      <div className="progress-head">
        <strong>
          {JOB_STATUS_LABELS[job.status] ?? job.status}
          {d && active ? ` — ${STAGE_LABELS[d.stage]}` : ''}
        </strong>
        <span className="progress-pct">{pct} %</span>
        {active && onCancel && (
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={onCancel}
            disabled={cancelling}
          >
            {cancelling ? 'Annulation…' : 'Annuler la transcription'}
          </button>
        )}
      </div>
      <progress max={1} value={job.progress} aria-label="Progression globale" />

      {d && (
        <dl className="progress-facts">
          <div>
            <dt>Périphérique</dt>
            <dd data-testid="progress-device">{deviceLabel(d)}</dd>
          </div>
          <div>
            <dt>Piste en cours</dt>
            <dd>
              {d.currentAudioIndex === null
                ? '—'
                : `${ROLE_LABELS[roleOf(d.currentAudioIndex)] ?? 'Piste'} (piste ${d.currentAudioIndex + 1})`}
            </dd>
          </div>
          <div>
            <dt>Temps écoulé</dt>
            <dd>{d.transcribeElapsedMs ? formatDuration(d.transcribeElapsedMs) : '—'}</dd>
          </div>
          <div>
            <dt>Vitesse</dt>
            <dd>{d.realtimeFactor ? `×${d.realtimeFactor} le temps réel` : 'mesure en cours'}</dd>
          </div>
          <div>
            <dt>Temps restant</dt>
            <dd>{d.etaMs !== null && active ? `≈ ${formatDuration(d.etaMs)}` : '—'}</dd>
          </div>
        </dl>
      )}

      {d?.fallbackReason && (
        <div className="callout callout-warning" data-testid="progress-fallback">
          <p>
            <strong>Le GPU n’a pas pu être utilisé.</strong>{' '}
            {d.fallbackHint?.summary ?? 'Échec CUDA.'}
          </p>
          {d.fallbackHint?.fix && <p className="small">Correction : {d.fallbackHint.fix}</p>}
          <details>
            <summary>Message d’origine</summary>
            <pre className="small">{d.fallbackReason}</pre>
          </details>
        </div>
      )}

      {d && d.tracks.length > 0 && (
        <ul className="track-progress" aria-label="Progression par piste">
          {d.tracks.map((t) => {
            const ratio = t.durationMs ? Math.min(1, t.positionMs / t.durationMs) : 0;
            return (
              <li
                key={t.audioIndex}
                className={t.audioIndex === d.currentAudioIndex ? 'current' : ''}
              >
                <span className={`badge role-${roleOf(t.audioIndex)}`}>
                  {ROLE_LABELS[roleOf(t.audioIndex)] ?? 'Piste'}
                </span>
                <span className="muted small">piste {t.audioIndex + 1}</span>
                <progress max={1} value={ratio} aria-label={`Piste ${t.audioIndex + 1}`} />
                <span className="small">
                  {t.status === 'completed'
                    ? 'terminée'
                    : t.status === 'running'
                      ? `${Math.round(ratio * 100)} %`
                      : t.positionMs > 0
                        ? `reprise à ${Math.round(ratio * 100)} %`
                        : 'en attente'}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {job.error && !active && (
        <p className="error small">
          {job.error.code} : {job.error.message}
        </p>
      )}
    </div>
  );
}
