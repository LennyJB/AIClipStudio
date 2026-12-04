import { useEffect, useState } from 'react';
import { api, type Recording, type RemovalPreview } from '../api';
import './remove-dialog.css';

const LABELS: [keyof RemovalPreview['willDelete'], string][] = [
  ['transcriptions', 'transcription(s)'],
  ['analyses', 'analyse(s)'],
  ['proposals', 'proposition(s) de clip (et leurs décisions)'],
  ['clipProjects', 'projet(s) de clip et leur historique d’édition'],
  ['renders', 'rendu(s) enregistré(s) en base (les fichiers exportés restent)'],
  ['contentDetections', 'détection(s) de types de contenu'],
  ['derivatives', 'fichier(s) de travail régénérables (audio, vidéo de travail…)'],
  ['jobs', 'traitement(s) terminé(s)'],
];

interface Props {
  recording: Recording;
  onRemoved: (r: Recording) => void;
  onClose: () => void;
}

/**
 * Confirmation explicite du retrait d'un enregistrement : ce qui sera effacé (lu sur le serveur),
 * ce qui est toujours conservé, et ce qui l'empêche maintenant. Rien n'est effacé sans la case
 * cochée puis le bouton nommant le fichier.
 */
export function RemoveRecordingDialog({ recording, onRemoved, onClose }: Props) {
  const [preview, setPreview] = useState<RemovalPreview | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.removalPreview(recording.id).then(
      (p) => alive && setPreview(p),
      (e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      alive = false;
    };
  }, [recording.id]);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.removeRecording(recording.id, recording.fileName);
      onRemoved(recording);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // Une raison nouvelle (traitement lancé entre-temps) : aperçu relu.
      api.removalPreview(recording.id).then(setPreview, () => undefined);
    } finally {
      setBusy(false);
    }
  };

  const blocked = (preview?.blockers.length ?? 0) > 0;
  const deleted = preview ? LABELS.filter(([k]) => preview.willDelete[k] > 0) : [];

  return (
    <div
      className="remove-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={`Retirer ${recording.fileName}`}
      data-testid="remove-dialog"
    >
      <h3>Retirer « {recording.fileName} » de l’application ?</h3>
      {!preview && !error && <p className="muted">Calcul de ce qui sera effacé…</p>}
      {preview && (
        <>
          <p>
            <strong>Sera effacé définitivement :</strong>
          </p>
          {deleted.length ? (
            <ul data-testid="remove-deleted">
              {deleted.map(([k, label]) => (
                <li key={k}>
                  {preview.willDelete[k]} {label}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">Aucune donnée produite pour l’instant.</p>
          )}
          <p>
            <strong>Toujours conservé :</strong>
          </p>
          <ul data-testid="remove-kept">
            {preview.kept.map((k) => (
              <li key={k}>{k}</li>
            ))}
          </ul>
          <p className="small muted">
            Réimporter ce fichier plus tard le rétablit, sans ses anciennes données.
          </p>
          {blocked && (
            <div className="error" data-testid="remove-blockers">
              Retrait impossible pour l’instant :
              <ul>
                {preview.blockers.map((b) => (
                  <li key={b.detail}>{b.detail}</li>
                ))}
              </ul>
              Rien n’est interrompu : attendez la fin, ou annulez-le depuis « Traitements ».
            </div>
          )}
          <label>
            <input
              type="checkbox"
              checked={understood}
              disabled={blocked || busy}
              onChange={(e) => setUnderstood(e.target.checked)}
            />{' '}
            Je comprends que ces données seront effacées.
          </label>
        </>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="remove-actions">
        <button type="button" onClick={onClose} disabled={busy}>
          Annuler
        </button>
        <button
          type="button"
          className="danger"
          disabled={!preview || blocked || !understood || busy}
          onClick={() => void remove()}
          data-testid="remove-confirm"
        >
          {busy ? 'Retrait…' : `Retirer « ${recording.fileName} »`}
        </button>
      </div>
    </div>
  );
}
