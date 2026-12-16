import { useCallback, useEffect, useState } from 'react';
import { api, type JobListItem, type JobStatus } from '../api';
import { formatDuration, JOB_STATUS_LABELS } from '../format';
import { deviceLabel } from './TranscriptionProgress';

/** Libellés des types de traitements (ceux qui ne sont pas listés gardent leur identifiant). */
export const JOB_TYPE_LABELS: Record<string, string> = {
  transcribe_recording: 'Transcription',
  extract_transcription_audio: 'Extraction de l’audio',
  extract_audio_stems: 'Pistes de montage',
  compute_waveform: 'Forme d’onde',
  prepare_analysis: 'Préparation de l’analyse (locale)',
  run_analysis: 'Analyse avec Claude',
  render_clip: 'Rendu de clip',
  video_proxy: 'Vidéo de travail',
  thumbnail_sprite: 'Vignettes',
  detect_content_types: 'Détection des types de contenu',
  install_vision_model: 'Téléchargement du modèle de reconnaissance d’image',
  import_video_asset: 'Préparation d’une vidéo de la bibliothèque',
};

type Filter = 'active' | 'failed' | 'done' | 'all';
const FILTERS: Record<Filter, { label: string; statuses?: JobStatus[] }> = {
  active: { label: 'En cours et en attente', statuses: ['running', 'queued'] },
  failed: { label: 'Échoués et arrêtés', statuses: ['failed', 'interrupted', 'cancelled'] },
  done: { label: 'Terminés', statuses: ['succeeded'] },
  all: { label: 'Tous' },
};
const ACTIVE = new Set<JobStatus>(['running', 'queued']);

function elapsed(j: JobListItem): number | null {
  if (!j.startedAt) return null;
  const end = j.finishedAt ? Date.parse(j.finishedAt) : Date.now();
  return Math.max(0, end - Date.parse(j.startedAt));
}

interface Props {
  /** Rafraîchissement quand un traitement est actif (ms) ; plus lent sinon. */
  pollMs?: number;
  idlePollMs?: number;
}

/**
 * Centre des traitements : état RÉEL de la file côté serveur (persistée), tous enregistrements
 * confondus. Annuler arrête réellement le travail ; relancer crée un nouveau traitement qui
 * reprend au point de contrôle. Changer d'écran ou recharger la page n'interrompt rien.
 */
export function JobsCenter({ pollMs = 1500, idlePollMs = 10_000 }: Props) {
  const [filter, setFilter] = useState<Filter>('active');
  const [jobs, setJobs] = useState<JobListItem[]>([]);
  const [counts, setCounts] = useState<{ active: number; failed: number }>({
    active: 0,
    failed: 0,
  });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  /** Lecture seule (aucune mise à jour d'état) : appliquée ensuite par `apply`. */
  const fetchJobs = useCallback(async () => {
    const [shown, all] = await Promise.all([
      api.jobs({
        ...(FILTERS[filter].statuses ? { status: FILTERS[filter].statuses } : {}),
        limit: 50,
      }),
      api.jobs({ status: ['running', 'queued', 'failed', 'interrupted'], limit: 200 }),
    ]);
    return { shown: shown.jobs, all: all.jobs };
  }, [filter]);

  const apply = useCallback((data: Awaited<ReturnType<typeof fetchJobs>>) => {
    setJobs(data.shown);
    setCounts({
      active: data.all.filter((j) => ACTIVE.has(j.status)).length,
      failed: data.all.filter((j) => j.status === 'failed' || j.status === 'interrupted').length,
    });
    setError(null);
  }, []);

  const unreachable = (err: unknown) =>
    setError(
      `Serveur local injoignable : ${err instanceof Error ? err.message : String(err)}. Nouvel essai automatique.`,
    );

  const load = useCallback(() => fetchJobs().then(apply, unreachable), [fetchJobs, apply]);

  useEffect(() => {
    let cancelled = false;
    const tick = () =>
      fetchJobs().then(
        (data) => {
          if (!cancelled) apply(data);
        },
        (err: unknown) => {
          if (!cancelled) unreachable(err);
        },
      );
    void tick();
    const timer = setInterval(() => void tick(), counts.active > 0 ? pollMs : idlePollMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [fetchJobs, apply, counts.active, pollMs, idlePollMs]);

  const act = async (id: string, kind: 'cancel' | 'retry') => {
    setPending(id);
    try {
      if (kind === 'cancel') await api.cancelJob(id);
      else await api.retryJob(id);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(null);
    }
  };

  return (
    <section className="card" aria-label="Centre des traitements" data-testid="jobs-center">
      <header className="card-header">
        <h2>Traitements</h2>
        <span className="muted small">
          {counts.active} actif(s) · {counts.failed} en échec ou interrompu(s)
        </span>
      </header>
      <div className="segmented" role="tablist" aria-label="Filtre des traitements">
        {(Object.keys(FILTERS) as Filter[]).map((f) => (
          <button
            key={f}
            type="button"
            role="tab"
            aria-selected={filter === f}
            className={filter === f ? 'active' : ''}
            onClick={() => setFilter(f)}
          >
            {FILTERS[f].label}
          </button>
        ))}
      </div>
      {error && <p className="error small">{error}</p>}
      {jobs.length === 0 && !error && <p className="muted">Aucun traitement.</p>}
      <ul className="job-list">
        {jobs.map((j) => {
          const d = j.progressDetail ?? null;
          const active = ACTIVE.has(j.status);
          const t = elapsed(j);
          return (
            <li key={j.id} className={`job job-${j.status}`} data-testid={`job-${j.id}`}>
              <div className="job-main">
                <span className={`status-chip status-${j.status}`}>
                  {JOB_STATUS_LABELS[j.status] ?? j.status}
                </span>
                <strong>{JOB_TYPE_LABELS[j.type] ?? j.type}</strong>
                {j.fileName && <span className="muted">{j.fileName}</span>}
                <span className="job-actions">
                  {active && (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={pending === j.id}
                      onClick={() => void act(j.id, 'cancel')}
                    >
                      Annuler
                    </button>
                  )}
                  {!active && j.status !== 'succeeded' && j.retryable && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={pending === j.id}
                      onClick={() => void act(j.id, 'retry')}
                    >
                      {j.type === 'transcribe_recording' ? 'Reprendre' : 'Relancer'}
                    </button>
                  )}
                </span>
              </div>
              {active && (
                <div className="job-progress">
                  <progress max={1} value={j.progress} aria-label={`Progression ${j.id}`} />
                  <span className="small">{Math.round(j.progress * 100)} %</span>
                </div>
              )}
              <p className="muted small">
                {d && `${deviceLabel(d)} · `}
                {d?.currentAudioIndex !== null && d?.currentAudioIndex !== undefined
                  ? `piste ${d.currentAudioIndex + 1} · `
                  : ''}
                {d?.realtimeFactor ? `×${d.realtimeFactor} le temps réel · ` : ''}
                {t !== null ? `durée ${formatDuration(t)}` : 'pas encore démarré'}
                {active && d?.etaMs ? ` · reste ≈ ${formatDuration(d.etaMs)}` : ''}
              </p>
              {j.error && (
                <details className="job-error">
                  <summary className="error small">{j.error.message.split('\n')[0]}</summary>
                  <pre className="small">
                    {j.error.code}
                    {'\n'}
                    {j.error.message}
                    {d?.fallbackReason ? `\n\nRepli CPU : ${d.fallbackReason}` : ''}
                  </pre>
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
