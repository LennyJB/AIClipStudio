import { useCallback, useEffect, useState } from 'react';
import { api, type Recording } from '../api';
import { formatDuration } from '../format';
import { warningLabel } from './media-warnings';
import { AnalysisPanel } from './AnalysisPanel';
import { ImportRecordings } from './ImportRecordings';
import { RemoveRecordingDialog } from './RemoveRecordingDialog';
import { cloudProvider, cloudWarning } from './source-location';
import { ContentTypesPanel } from './ContentTypesPanel';
import { ClipsPanel } from './clips/ClipsPanel';
import { ReviewPanel } from './ReviewPanel';
import { TracksPanel } from './TracksPanel';
import { TranscriptionPanel } from './TranscriptionPanel';

const ROLE_LABELS: Record<string, string> = {
  mix: 'Tout',
  mic: 'Micro',
  discord: 'Discord',
  game: 'Jeu',
  unknown: 'inconnu',
};

/** Pistes et état du fichier : un fichier incomplet n'est jamais présenté comme valide. */
export function RecordingHealth({ recording: r }: { recording: Recording }) {
  const degraded = r.health?.status === 'degraded';
  const single = r.audioTracks.length === 1;
  return (
    <div className="small" data-testid="recording-health">
      <p className={degraded ? 'error' : 'muted'}>
        {degraded ? 'Fichier partiellement exploitable' : 'Fichier lisible'}
        {r.container ? ` · ${r.container.toUpperCase()}` : ''} · {r.audioTracks.length} piste(s)
        audio :{' '}
        {r.audioTracks
          .map((t) => `${ROLE_LABELS[t.role] ?? t.role}${t.title ? ` (« ${t.title} »)` : ''}`)
          .join(', ')}
      </p>
      {cloudWarning(r) && (
        <p className="warn" data-testid="recording-cloud">
          {cloudWarning(r)}
        </p>
      )}
      {single && (
        <p className="muted">
          Piste unique : traitée comme « Tout » (son mixé d’origine, jamais séparé). Son export et
          ses sous-titres exigent la déclaration de sa composition et les accords des voix
          présentes.
        </p>
      )}
      {(r.warnings ?? []).length > 0 && (
        <ul>
          {(r.warnings ?? []).map((w) => (
            <li key={w} className={r.health?.issues.includes(w) ? 'error' : 'muted'}>
              {warningLabel(w)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Enregistrements importés et leur transcription. */
export function Recordings() {
  const [recordings, setRecordings] = useState<Recording[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Compteur de décisions de la revue : fait relire la liste des clips (propositions acceptées).
  const [decisions, setDecisions] = useState(0);
  const onDecisionChanged = useCallback(() => setDecisions((n) => n + 1), []);

  useEffect(() => {
    api
      .recordings()
      .then((r) => setRecordings(r.recordings))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  const onImported = (r: Recording, created: boolean) => {
    setRecordings((list) => [r, ...(list ?? []).filter((x) => x.id !== r.id)]);
    setSelected(r.id);
    setNotice(
      `${created ? 'Importé' : 'Déjà importé'} : ${r.fileName}${r.health?.status === 'degraded' ? ' — fichier partiellement exploitable, voir les anomalies' : ''}`,
    );
  };

  const current = recordings?.find((r) => r.id === selected) ?? null;
  const [removing, setRemoving] = useState<Recording | null>(null);
  const onRemoved = (r: Recording) => {
    setRecordings((list) => (list ?? []).filter((x) => x.id !== r.id));
    if (selected === r.id) setSelected(null);
    setRemoving(null);
    setNotice(`Retiré : ${r.fileName} (la vidéo originale et les exports sont conservés)`);
  };

  return (
    <>
      <section className="card" aria-label="Enregistrements">
        <h2>Enregistrements</h2>
        <ImportRecordings onImported={onImported} />
        {notice && (
          <p className="small" role="status" data-testid="import-notice">
            {notice}
          </p>
        )}
        {error && <p className="error">{error}</p>}
        {recordings?.length === 0 && (
          <p className="muted">
            Aucun enregistrement. Cliquez sur « Importer » et choisissez vos vidéos.
          </p>
        )}
        {recordings && recordings.length > 0 && (
          <ul className="recordings">
            {recordings.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  aria-pressed={r.id === selected}
                  onClick={() => setSelected(r.id)}
                >
                  {r.fileName}
                </button>{' '}
                <span className="muted">
                  {formatDuration(r.durationSec === null ? null : r.durationSec * 1000)} ·{' '}
                  {r.gameId}
                </span>
                {r.health?.status === 'degraded' && (
                  <span className="error small" data-testid="recording-degraded">
                    {' '}
                    · partiellement exploitable
                  </span>
                )}{' '}
                <button
                  type="button"
                  className="link small"
                  onClick={() => setRemoving(r)}
                  aria-label={`Retirer ${r.fileName}`}
                >
                  Retirer…
                </button>
              </li>
            ))}
          </ul>
        )}
        {removing && (
          <RemoveRecordingDialog
            key={removing.id}
            recording={removing}
            onRemoved={onRemoved}
            onClose={() => setRemoving(null)}
          />
        )}
        {current && <RecordingHealth recording={current} />}
      </section>
      {current && (
        <TracksPanel
          key={`tracks-${current.id}`}
          recording={current}
          onRecordingChange={(u) =>
            setRecordings((list) => (list ?? []).map((x) => (x.id === u.id ? u : x)))
          }
        />
      )}
      {current && <TranscriptionPanel key={current.id} recording={current} />}
      {current && <ContentTypesPanel key={`content-${current.id}`} recording={current} />}
      {current && <AnalysisPanel key={`analysis-${current.id}`} recording={current} />}
      {current && (
        <ReviewPanel
          key={`review-${current.id}`}
          recordingId={current.id}
          onDecisionChanged={onDecisionChanged}
        />
      )}
      {current && (
        <ClipsPanel
          key={`clips-${current.id}`}
          recordingId={current.id}
          refreshToken={decisions}
          cloudProvider={cloudProvider(current)}
        />
      )}
    </>
  );
}
