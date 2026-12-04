/**
 * Export brut d'une proposition acceptée : MP4 au format d'origine (16:9), vidéo copiée sans
 * ré-encodage, une seule piste son mixée (pistes autorisées seulement). Pour monter ailleurs.
 */
import { useCallback, useEffect, useState } from 'react';
import { api, getJson, send } from '../../api';
import { formatDuration } from '../../format';
import { errorMessage } from './messages';

export interface RawExportView {
  jobId: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'cancelled';
  progress: number;
  startMs: number;
  endMs: number;
  result: {
    fileName: string;
    sizeBytes: number;
    actualStartMs: number;
    durationMs: number;
    width: number | null;
    height: number | null;
  } | null;
  error: { code: string; message: string } | null;
  downloadUrl: string | null;
}

export const rawExportApi = {
  list: (proposalId: string) =>
    getJson<{ exports: RawExportView[] }>(`/api/proposals/${proposalId}/raw-exports`),
  request: (proposalId: string, marginBeforeMs: number, marginAfterMs: number) =>
    getJson<{ export: RawExportView; reused: boolean }>(
      `/api/proposals/${proposalId}/raw-export`,
      send('POST', { marginBeforeMs, marginAfterMs }),
    ),
};

const mb = (b: number) => `${(b / 1024 / 1024).toFixed(1)} Mo`;

export function RawExport({ proposalId, pollMs = 1000 }: { proposalId: string; pollMs?: number }) {
  const [last, setLast] = useState<RawExportView | null>(null);
  const [before, setBefore] = useState('0');
  const [after, setAfter] = useState('0');
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(
    () => rawExportApi.list(proposalId).then((l) => setLast(l.exports[0] ?? null)),
    [proposalId],
  );
  useEffect(() => {
    reload().catch((e: unknown) => setError(errorMessage(e)));
  }, [reload]);

  const running = last !== null && (last.status === 'queued' || last.status === 'running');
  useEffect(() => {
    if (!running || !last) return;
    const t = setInterval(() => {
      api.job(last.jobId).then(
        (j) => {
          if (j.job.status !== 'queued' && j.job.status !== 'running') {
            reload().catch(() => undefined);
          } else setLast((l) => (l ? { ...l, progress: j.job.progress } : l));
        },
        () => undefined,
      );
    }, pollMs);
    return () => clearInterval(t);
  }, [running, last, pollMs, reload]);

  const start = async () => {
    setError(null);
    const b = Math.round(Number(before) * 1000);
    const a = Math.round(Number(after) * 1000);
    if (!Number.isFinite(b) || !Number.isFinite(a) || b < 0 || a < 0 || b > 60_000 || a > 60_000) {
      setError('Marges entre 0 et 60 secondes.');
      return;
    }
    try {
      setLast((await rawExportApi.request(proposalId, b, a)).export);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <div className="raw-export small" data-testid={`raw-export-${proposalId}`}>
      <label>
        Marge avant (s){' '}
        <input
          aria-label="Marge avant"
          type="number"
          min={0}
          max={60}
          size={4}
          value={before}
          onChange={(e) => setBefore(e.target.value)}
        />
      </label>{' '}
      <label>
        après (s){' '}
        <input
          aria-label="Marge après"
          type="number"
          min={0}
          max={60}
          size={4}
          value={after}
          onChange={(e) => setAfter(e.target.value)}
        />
      </label>{' '}
      <button type="button" disabled={running} onClick={() => void start()}>
        Exporter le MP4 brut (format d’origine)
      </button>
      {running && (
        <span role="status"> export en cours… {Math.round((last?.progress ?? 0) * 100)} %</span>
      )}
      {last?.status === 'succeeded' && last.result && last.downloadUrl && (
        <span>
          {' '}
          <a href={last.downloadUrl} download={last.result.fileName}>
            Télécharger {last.result.fileName}
          </a>{' '}
          <span className="muted">
            ({formatDuration(last.result.durationMs)}, {last.result.width}×{last.result.height},{' '}
            {mb(last.result.sizeBytes)}
            {last.result.actualStartMs < last.startMs &&
              ` ; commence ${formatDuration(last.startMs - last.result.actualStartMs)} plus tôt (image clé)`}
            )
          </span>
        </span>
      )}
      {last?.status === 'failed' && last.error && (
        <span className="error"> Échec : {last.error.message}</span>
      )}
      {error && <span className="error"> {error}</span>}
    </div>
  );
}
