import { useRef, useState } from 'react';
import { api, ApiError, type Recording } from '../api';
import { formatBytes, formatDuration } from '../format';
import { cloudWarning } from './source-location';
import './import.css';

type ItemStatus = 'pending' | 'importing' | 'imported' | 'duplicate' | 'error';

interface Item {
  key: string;
  fileName: string;
  path: string | null;
  status: ItemStatus;
  message?: string;
  recording?: Recording;
}

const STATUS_LABELS: Record<ItemStatus, string> = {
  pending: 'En attente',
  importing: 'Contrôle du fichier…',
  imported: 'Importé',
  duplicate: 'Déjà importé',
  error: 'Erreur',
};

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Taille, durée et format d'un enregistrement importé. */
function describe(r: Recording): string {
  return [
    r.sizeBytes !== undefined ? formatBytes(r.sizeBytes) : null,
    r.durationSec !== null ? formatDuration(r.durationSec * 1000) : 'durée inconnue',
    r.container ? r.container.toUpperCase() : null,
    `${r.audioTracks.length} piste(s) audio`,
  ]
    .filter(Boolean)
    .join(' · ');
}

interface Props {
  /** Appelé pour chaque fichier importé (ou déjà présent). */
  onImported: (r: Recording, created: boolean) => void;
}

/**
 * Import d'enregistrements comme dans une application Windows classique : « Importer » ouvre
 * l'explorateur natif (sélection multiple), puis chaque fichier choisi est importé
 * automatiquement, l'un après l'autre, avec son état. Aucun chemin n'est jamais saisi.
 * Les fichiers sont seulement référencés : jamais copiés, déplacés ni modifiés.
 */
export function ImportRecordings({ onImported }: Props) {
  const [phase, setPhase] = useState<'idle' | 'picking' | 'importing'>('idle');
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState<string | null>(null);
  // Garde synchrone : un double clic n'ouvre jamais deux fenêtres ni deux imports.
  const busyRef = useRef(false);

  const update = (key: string, patch: Partial<Item>) =>
    setItems((list) => list.map((it) => (it.key === key ? { ...it, ...patch } : it)));

  const run = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setError(null);
    setPhase('picking');
    try {
      let picked;
      try {
        picked = await api.pickFiles();
      } catch (err) {
        setError(
          err instanceof ApiError && err.code === 'TOOL_MISSING'
            ? `${err.message}.`
            : `Impossible d’ouvrir l’explorateur de fichiers : ${errorMessage(err)}`,
        );
        return;
      }
      if (picked.cancelled) return;
      const batch: Item[] = [
        ...picked.files.map((f, i) => ({
          key: `${Date.now()}-${i}`,
          fileName: f.fileName,
          path: f.path,
          status: 'pending' as const,
        })),
        ...picked.rejected.map((f, i) => ({
          key: `${Date.now()}-r${i}`,
          fileName: f.fileName,
          path: null,
          status: 'error' as const,
          message: `Ignoré : ${f.reason}`,
        })),
      ];
      setItems(batch);
      setPhase('importing');
      for (const it of batch) {
        if (!it.path) continue;
        update(it.key, { status: 'importing' });
        try {
          const res = await api.importRecording({ path: it.path });
          update(it.key, {
            status: res.created ? 'imported' : 'duplicate',
            recording: res.recording,
            ...(res.recording.health?.status === 'degraded'
              ? { message: 'Fichier partiellement exploitable : voir ses anomalies' }
              : cloudWarning(res.recording)
                ? { message: cloudWarning(res.recording)! }
                : {}),
          });
          onImported(res.recording, res.created);
        } catch (err) {
          update(it.key, { status: 'error', message: errorMessage(err) });
        }
      }
    } finally {
      busyRef.current = false;
      setPhase('idle');
    }
  };

  const toImport = items.filter((i) => i.path !== null);
  const finished = toImport.filter((i) => !['pending', 'importing'].includes(i.status)).length;
  const failed = items.filter((i) => i.status === 'error').length;

  return (
    <div className="import-panel" data-testid="import-panel">
      <div className="import-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void run()}
          disabled={phase !== 'idle'}
          data-testid="import-button"
        >
          {phase === 'picking'
            ? 'Choisissez vos vidéos dans l’explorateur…'
            : phase === 'importing'
              ? 'Import en cours…'
              : 'Importer'}
        </button>
        <span className="small muted">
          MKV, MP4, MOV, M4V ou TS · plusieurs fichiers possibles · les vidéos sont seulement lues,
          jamais copiées ni modifiées
        </span>
      </div>

      {error && (
        <p className="error" role="alert" data-testid="import-error">
          {error}
        </p>
      )}

      {items.length > 0 && (
        <div className="import-queue" role="status" aria-label="Progression de l’import">
          {toImport.length > 0 && (
            <div className="import-progress">
              <progress max={toImport.length} value={finished} aria-label="Fichiers importés" />
              <span className="small">
                {finished} / {toImport.length} fichier(s)
                {failed > 0 ? ` · ${failed} en erreur` : ''}
              </span>
            </div>
          )}
          <ul className="import-items">
            {items.map((it) => (
              <li key={it.key} className={`import-item status-${it.status}`}>
                <span className={`status-chip status-${it.status}`}>
                  {STATUS_LABELS[it.status]}
                </span>
                <strong>{it.fileName}</strong>
                {it.status === 'importing' && (
                  <span className="small muted">
                    empreinte, pistes audio et contrôle de lecture
                  </span>
                )}
                {it.recording && <span className="small muted">{describe(it.recording)}</span>}
                {it.message && (
                  <span className={`small ${it.status === 'error' ? 'error' : 'warn'}`}>
                    {it.message}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
