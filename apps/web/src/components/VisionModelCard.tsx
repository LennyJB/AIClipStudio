import { useCallback, useEffect, useState } from 'react';
import { api, visionApi, type Job, type VisionModelStatus } from '../api';

const mb = (bytes: number) => `${Math.round(bytes / 1e6)} Mo`;

interface Props {
  pollMs?: number;
  /** Appelé quand le modèle est installé ou supprimé (la détection actuelle peut être périmée). */
  onChange?: () => void;
}

/**
 * Reconnaissance d'image FACULTATIVE (modèle CLIP local) : rien n'est téléchargé sans la case
 * cochée PUIS le bouton nommant la taille exacte. Une fois installé, le modèle s'exécute sur cet
 * ordinateur : aucune image n'est envoyée.
 */
export function VisionModelCard({ pollMs = 1000, onChange }: Props) {
  const [status, setStatus] = useState<VisionModelStatus | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  const load = useCallback(
    () =>
      visionApi.status().then((s) => {
        setStatus(s);
        setJob(s.job);
        return s;
      }),
    [],
  );
  useEffect(() => {
    load().catch(fail);
  }, [load]);

  const busy = job !== null && (job.status === 'queued' || job.status === 'running');
  useEffect(() => {
    if (!busy || !job) return;
    const timer = setInterval(() => {
      api.job(job.id).then(
        (j) => {
          setJob(j.job);
          if (j.job.status !== 'queued' && j.job.status !== 'running') {
            load()
              .then((s) => s.state === 'installed' && onChange?.())
              .catch(fail);
          }
        },
        () => undefined,
      );
    }, pollMs);
    return () => clearInterval(timer);
  }, [busy, job, pollMs, load, onChange]);

  if (!status) return null;
  const total = status.model.totalBytes;

  const install = async () => {
    setError(null);
    try {
      const s = await visionApi.install(total);
      setStatus(s);
      setJob(s.job);
    } catch (e) {
      fail(e);
    }
  };
  const remove = async () => {
    setError(null);
    try {
      setStatus(await visionApi.remove());
      setConfirmRemove(false);
      setAccepted(false);
      onChange?.();
    } catch (e) {
      fail(e);
    }
  };
  const cancel = async () => {
    if (!job) return;
    try {
      setJob((await api.cancelJob(job.id)).job);
      await load();
    } catch (e) {
      fail(e);
    }
  };

  return (
    <div className="vision-model" data-testid="vision-model">
      <h3>Reconnaissance d’image (facultative)</h3>
      {status.state === 'installed' ? (
        <>
          <p className="small">
            <span className="ok">Installée</span> : {status.model.name}, {mb(total)}, licence{' '}
            {status.model.license}. Elle reconnaît à l’écran un jeu, une webcam, une vidéo regardée,
            un plateau ou une rue, sur cet ordinateur : aucune image n’est envoyée. Relancez la
            détection pour l’utiliser.
          </p>
          {confirmRemove ? (
            <p className="small">
              Supprimer le modèle de cet ordinateur ({mb(total)}) ? Il faudra le retélécharger pour
              s’en resservir.{' '}
              <button
                type="button"
                onClick={() => void remove()}
                data-testid="vision-remove-confirm"
              >
                Supprimer
              </button>{' '}
              <button type="button" onClick={() => setConfirmRemove(false)}>
                Annuler
              </button>
            </p>
          ) : (
            <button type="button" className="link small" onClick={() => setConfirmRemove(true)}>
              Supprimer le modèle…
            </button>
          )}
        </>
      ) : busy ? (
        <p role="status" className="small" data-testid="vision-progress">
          Téléchargement du modèle : {Math.round((job?.progress ?? 0) * 100)} % de {mb(total)}{' '}
          <button type="button" onClick={() => void cancel()}>
            Annuler
          </button>
        </p>
      ) : (
        <>
          <p className="small muted">
            Sans elle, seuls les mots prononcés désignent un format. Avec elle, l’image aussi : un
            jeu, une webcam, une vidéo regardée, un plateau ou une rue sont reconnus même sans mot
            caractéristique. Modèle {status.model.name} (licence {status.model.license}),{' '}
            <strong>{mb(total)}</strong> téléchargés une seule fois depuis{' '}
            <code>{status.model.source}</code> (version figée, empreintes vérifiées), puis exécutés
            sur cet ordinateur : aucune image n’est envoyée.
          </p>
          {status.lastError && (
            <p className="error small" data-testid="vision-error">
              Dernier téléchargement échoué : {status.lastError}
            </p>
          )}
          <label className="small">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
            />{' '}
            J’accepte de télécharger {mb(total)}.
          </label>{' '}
          <button
            type="button"
            disabled={!accepted}
            onClick={() => void install()}
            data-testid="vision-install"
          >
            Télécharger le modèle ({mb(total)})
          </button>
        </>
      )}
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
