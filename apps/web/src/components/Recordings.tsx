import { useEffect, useState } from 'react';
import { analysisApi, api, type Recording } from '../api';
import { useJobs, useRecordings } from '../app/data';
import { href, navigate } from '../app/router';
import { formatBytes, formatDuration } from '../format';
import { PageHeader } from '../pages/PageHeader';
import { Badge, Button, Callout, EmptyState, Skeleton, type Tone } from '../ui/components';
import { warningLabel } from './media-warnings';
import { ImportRecordings } from './ImportRecordings';
import { RemoveRecordingDialog } from './RemoveRecordingDialog';
import { cloudWarning } from './source-location';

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

const dateFmt = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
export const formatDate = (iso: string | undefined) => {
  if (!iso) return '—';
  const d = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? '—' : dateFmt.format(d);
};

interface RowStatus {
  transcription: { label: string; tone: Tone } | null;
  analysis: { label: string; tone: Tone } | null;
}

/** États d'une ligne, lus sur le serveur (pistes et analyses) ; rien n'est supposé. */
function useRowStatus(r: Recording): RowStatus {
  const { active, generation } = useJobs();
  const [base, setBase] = useState<RowStatus>({ transcription: null, analysis: null });
  useEffect(() => {
    let alive = true;
    void Promise.all([
      api.tracks(r.id).catch(() => null),
      analysisApi.runs(r.id).catch(() => null),
    ]).then(([t, a]) => {
      if (!alive) return;
      const done = t?.tracks.some((x) => x.transcription?.status === 'completed') ?? false;
      const transcription: RowStatus['transcription'] = !t
        ? null
        : done && t.toTranscribe.length === 0
          ? { label: 'Transcrit', tone: 'ok' }
          : done
            ? { label: `${t.toTranscribe.length} piste(s) restante(s)`, tone: 'warn' }
            : { label: 'À transcrire', tone: 'neutral' };
      const runs = a?.runs ?? null;
      const analysis: RowStatus['analysis'] = !runs
        ? null
        : runs.some((x) => x.mode === 'claude' && x.status === 'completed')
          ? { label: 'Analysé', tone: 'ok' }
          : runs.some((x) => x.status === 'completed')
            ? { label: 'Préparé (local)', tone: 'info' }
            : { label: 'Non analysé', tone: 'neutral' };
      setBase({ transcription, analysis });
    });
    return () => {
      alive = false;
    };
  }, [r.id, generation]);
  const mine = active.filter((j) => j.recordingId === r.id);
  const tj = mine.find((j) => j.type === 'transcribe_recording');
  const aj = mine.find((j) => j.type === 'run_analysis' || j.type === 'prepare_analysis');
  return {
    transcription: tj
      ? {
          label:
            tj.status === 'queued' ? 'En attente' : `En cours · ${Math.round(tj.progress * 100)} %`,
          tone: 'accent',
        }
      : base.transcription,
    analysis: aj ? { label: 'En cours', tone: 'accent' } : base.analysis,
  };
}

function StatusCell({ s }: { s: { label: string; tone: Tone } | null }) {
  return s ? (
    <Badge tone={s.tone} dot>
      {s.label}
    </Badge>
  ) : (
    <span className="faint">—</span>
  );
}

function RecordingRow({
  r,
  selected,
  onSelect,
  onRemove,
}: {
  r: Recording;
  selected: boolean;
  onSelect: (v: boolean) => void;
  onRemove: () => void;
}) {
  const status = useRowStatus(r);
  const degraded = r.health?.status === 'degraded';
  return (
    <tr className={selected ? 'selected' : undefined}>
      <td className="col-check">
        <input
          type="checkbox"
          checked={selected}
          onChange={(e) => onSelect(e.target.checked)}
          aria-label={`Sélectionner ${r.fileName}`}
        />
      </td>
      <td className="col-name">
        <button
          type="button"
          className="link-button"
          onClick={() => navigate(href.recording(r.id))}
        >
          {r.fileName}
        </button>
        <span className="row-sub">
          {r.container ? r.container.toUpperCase() : ''} · {r.audioTracks.length} piste(s) audio
          {cloudWarning(r) ? ' · dossier synchronisé' : ''}
        </span>
      </td>
      <td className="num">
        {formatDuration(r.durationSec === null ? null : r.durationSec * 1000)}
      </td>
      <td className="nowrap">{formatDate(r.createdAt)}</td>
      <td className="num">{r.sizeBytes !== undefined ? formatBytes(r.sizeBytes) : '—'}</td>
      <td>
        {degraded ? (
          <span data-testid="recording-degraded">
            <Badge tone="danger" dot>
              Partiellement exploitable
            </Badge>
          </span>
        ) : (
          <Badge tone="ok" dot>
            Importé
          </Badge>
        )}
      </td>
      <td>
        <StatusCell s={status.transcription} />
      </td>
      <td>
        <StatusCell s={status.analysis} />
      </td>
      <td className="col-actions">
        <Button
          size="sm"
          variant="ghost"
          icon="arrowRight"
          onClick={() => navigate(href.recording(r.id))}
        >
          Ouvrir
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon="trash"
          onClick={onRemove}
          aria-label={`Retirer ${r.fileName}`}
        >
          Retirer…
        </Button>
      </td>
    </tr>
  );
}

/**
 * Enregistrements importés : liste compacte avec leur état réel, import par l'explorateur
 * Windows, sélection multiple et retrait protégé (une confirmation explicite par fichier).
 */
export function Recordings() {
  const { recordings, error, upsert, remove } = useRecordings();
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // File de retraits : chaque fichier demande sa propre confirmation explicite.
  const [removals, setRemovals] = useState<Recording[]>([]);
  const removing = removals[0] ?? null;

  const onImported = (r: Recording, created: boolean) => {
    upsert(r);
    setNotice(
      `${created ? 'Importé' : 'Déjà importé'} : ${r.fileName}${r.health?.status === 'degraded' ? ' — fichier partiellement exploitable, voir les anomalies' : ''}`,
    );
  };
  const onRemoved = (r: Recording) => {
    remove(r.id);
    setSelected((s) => {
      const n = new Set(s);
      n.delete(r.id);
      return n;
    });
    setRemovals((l) => l.slice(1));
    setNotice(`Retiré : ${r.fileName} (la vidéo originale et les exports sont conservés)`);
  };
  const toggle = (id: string, v: boolean) =>
    setSelected((s) => {
      const n = new Set(s);
      if (v) n.add(id);
      else n.delete(id);
      return n;
    });
  const list = recordings ?? [];
  const chosen = list.filter((r) => selected.has(r.id));
  const all = list.length > 0 && chosen.length === list.length;

  return (
    <div className="page">
      <PageHeader
        title="Enregistrements"
        description="Vos vidéos sont seulement lues : jamais copiées, déplacées ni modifiées."
      />
      <section className="panel" aria-label="Enregistrements">
        <div className="panel-body">
          <ImportRecordings onImported={onImported} />
          {notice && (
            <p className="small notice-line" role="status" data-testid="import-notice">
              {notice}
            </p>
          )}
          {error && (
            <Callout tone="danger" role="alert" title="Liste indisponible">
              {error}
            </Callout>
          )}
        </div>
        {recordings === null && !error && (
          <div className="panel-body">
            <Skeleton lines={4} />
          </div>
        )}
        {recordings?.length === 0 && (
          <EmptyState icon="film" title="Aucun enregistrement">
            Cliquez sur « Importer » et choisissez vos vidéos dans l’explorateur.
          </EmptyState>
        )}
        {list.length > 0 && (
          <>
            {chosen.length > 0 && (
              <div className="bulk-bar" role="region" aria-label="Sélection">
                <strong>{chosen.length} sélectionné(s)</strong>
                <Button size="sm" variant="danger" icon="trash" onClick={() => setRemovals(chosen)}>
                  Retirer la sélection…
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                  Tout désélectionner
                </Button>
              </div>
            )}
            <div className="table-scroll">
              <table className="data-table recordings-table">
                <thead>
                  <tr>
                    <th className="col-check">
                      <input
                        type="checkbox"
                        checked={all}
                        onChange={(e) =>
                          setSelected(e.target.checked ? new Set(list.map((r) => r.id)) : new Set())
                        }
                        aria-label="Tout sélectionner"
                      />
                    </th>
                    <th>Nom</th>
                    <th className="num">Durée</th>
                    <th>Importé le</th>
                    <th className="num">Taille</th>
                    <th>Fichier</th>
                    <th>Transcription</th>
                    <th>Analyse</th>
                    <th className="col-actions">
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((r) => (
                    <RecordingRow
                      key={r.id}
                      r={r}
                      selected={selected.has(r.id)}
                      onSelect={(v) => toggle(r.id, v)}
                      onRemove={() => setRemovals([r])}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
      {removing && (
        <RemoveRecordingDialog
          key={removing.id}
          recording={removing}
          onRemoved={onRemoved}
          onClose={() => setRemovals((l) => l.slice(1))}
        />
      )}
    </div>
  );
}
