import { useCallback, useEffect, useState } from 'react';
import { api, type Recording, type TrackOverview } from '../api';
import { formatSourceMs } from '../format';
import './tracks.css';

/** Rôles proposés, avec ce qu'ils signifient (jamais de composition inventée). */
export const TRACK_ROLES: { value: string; label: string; help: string }[] = [
  { value: 'mic', label: 'Micro', help: 'votre voix seule' },
  { value: 'discord', label: 'Discord', help: 'conversations Discord seules' },
  {
    value: 'game',
    label: 'Jeu',
    help: 'son du jeu, et voix des joueurs en jeu s’il y en a sur cette piste',
  },
  {
    value: 'mix',
    label: 'Tout (mix)',
    help: 'piste globale de composition inconnue : jamais traitée comme Micro, Jeu ou Discord',
  },
  { value: 'unknown', label: 'Inconnu', help: 'rôle non établi' },
];
const ROLE_LABEL = Object.fromEntries(TRACK_ROLES.map((r) => [r.value, r.label]));

/** Provenance du rôle affiché : seul « confirmé par vous » est une certitude. */
export function roleOrigin(t: TrackOverview): string {
  switch (t.roleSource) {
    case 'override':
      return 'confirmé par vous';
    case 'title':
      return `déduit du nom de la piste${t.title ? ` « ${t.title} »` : ''} — à vérifier`;
    case 'config':
      return 'supposé d’après l’ordre des pistes — à vérifier';
    case 'single_track':
      return 'piste unique : son mixé d’origine, composition inconnue';
    default:
      return 'inconnu — à définir';
  }
}

const parseClock = (v: string): number | null => {
  const parts = v.trim().split(':').map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return Math.round(parts.reduce((acc, n) => acc * 60 + n, 0) * 1000);
};

type Preview =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ready'; url: string; startMs: number; endMs: number }
  | { state: 'error'; message: string };

/** Écoute d'un extrait de 30 s d'une piste, à la position choisie (lecture locale). */
function TrackListen({
  recordingId,
  audioIndex,
  pollMs,
}: {
  recordingId: string;
  audioIndex: number;
  pollMs: number;
}) {
  const [at, setAt] = useState('0:05:00');
  const [preview, setPreview] = useState<Preview>({ state: 'idle' });

  const listen = async () => {
    const startMs = parseClock(at);
    if (startMs === null) {
      setPreview({ state: 'error', message: 'Position invalide (h:mm:ss)' });
      return;
    }
    setPreview({ state: 'loading' });
    try {
      for (;;) {
        const res = await api.prepareTrackPreview(recordingId, audioIndex, startMs);
        if (res.status === 'ready') {
          setPreview({
            state: 'ready',
            url: api.trackPreviewUrl(recordingId, audioIndex, startMs),
            startMs: res.startMs,
            endMs: res.endMs,
          });
          return;
        }
        if (res.job && ['failed', 'cancelled', 'interrupted'].includes(res.job.status)) {
          throw new Error(res.job.error?.message ?? 'Extraction impossible');
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
    } catch (err) {
      setPreview({ state: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div className="track-listen">
      <label className="small">
        À partir de{' '}
        <input
          className="clock"
          value={at}
          onChange={(e) => setAt(e.target.value)}
          aria-label={`Position d’écoute de la piste ${audioIndex + 1}`}
        />
      </label>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        onClick={() => void listen()}
        disabled={preview.state === 'loading'}
      >
        {preview.state === 'loading' ? 'Extraction…' : 'Écouter 30 s'}
      </button>
      {preview.state === 'ready' && (
        <>
          <audio
            controls
            autoPlay
            src={preview.url}
            aria-label={`Extrait de la piste ${audioIndex + 1}`}
          />
          <span className="small muted">
            {formatSourceMs(preview.startMs)} → {formatSourceMs(preview.endMs)}
          </span>
        </>
      )}
      {preview.state === 'error' && <span className="error small">{preview.message}</span>}
    </div>
  );
}

interface Props {
  recording: Recording;
  onRecordingChange: (r: Recording) => void;
  pollMs?: number;
}

/**
 * Pistes audio : écouter chacune, choisir son rôle, confirmer. Les transcriptions sont liées à la
 * PISTE : corriger un rôle n'en perd aucune ; seules les pistes de voix jamais transcrites restent à
 * transcrire. Aucune piste n'est fusionnée ni séparée, aucune composition n'est supposée.
 */
export function TracksPanel({ recording, onRecordingChange, pollMs = 1000 }: Props) {
  const [tracks, setTracks] = useState<TrackOverview[] | null>(null);
  const [toTranscribe, setToTranscribe] = useState<number[]>([]);
  const [roles, setRoles] = useState<string[]>(() => recording.audioTracks.map((t) => t.role));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const fetchTracks = useCallback(() => api.tracks(recording.id), [recording.id]);

  useEffect(() => {
    let cancelled = false;
    fetchTracks().then(
      (r) => {
        if (cancelled) return;
        setTracks(r.tracks);
        setToTranscribe(r.toTranscribe);
        setRoles(r.tracks.map((t) => t.role));
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [fetchTracks]);

  const changed = tracks !== null && tracks.some((t, i) => roles[i] !== t.role);
  const unconfirmed = tracks?.filter((t) => !t.confirmed).length ?? 0;
  const transcribed = tracks?.some((t) => t.transcription?.status === 'completed') ?? false;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.confirmTrackRoles(recording.id, roles);
      onRecordingChange(res.recording);
      const r = await fetchTracks();
      setTracks(r.tracks);
      setToTranscribe(r.toTranscribe);
      setRoles(r.tracks.map((t) => t.role));
      setNotice(
        r.toTranscribe.length
          ? 'Rôles confirmés. Des pistes de voix ne sont pas encore transcrites (voir ci-dessous).'
          : 'Rôles confirmés. Les transcriptions existantes restent valables.',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const transcribeMissing = async () => {
    setBusy(true);
    setError(null);
    try {
      const cfg = await api.transcriptionConfig();
      await api.startTranscription(recording.id, cfg.defaultModel);
      setNotice(
        'Transcription lancée : les pistes déjà transcrites avec les mêmes réglages ne sont pas retranscrites. Suivi dans « Transcription ».',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card tracks-panel" aria-label="Pistes audio" data-testid="tracks-panel">
      <h2>Pistes audio</h2>
      <p className="small muted">
        Écoutez chaque piste avant de lui attribuer un rôle. L’écoute reste sur cet ordinateur. Une
        piste « Tout » n’est jamais considérée comme votre micro, le jeu ou Discord.
      </p>
      {unconfirmed > 0 && (
        <p className="callout callout-warning small" data-testid="tracks-unconfirmed">
          {unconfirmed} piste(s) au rôle non confirmé : vérifiez-les puis confirmez.
          {tracks?.some((t) => t.roleSource === 'config') &&
            ' Les pistes dont le rôle est supposé d’après leur ordre ne sont ni exportées ni sous-titrées tant que vous ne l’avez pas confirmé.'}
          {transcribed &&
            ' Une transcription existe déjà : la corriger ne la perd pas, seules les pistes de voix manquantes seront à transcrire.'}
        </p>
      )}
      {error && <p className="error">{error}</p>}
      {notice && (
        <p className="small" role="status">
          {notice}
        </p>
      )}
      {tracks && (
        <ol className="track-list">
          {tracks.map((t, i) => (
            <li key={t.audioIndex} className="track" data-testid={`track-${t.audioIndex}`}>
              <div className="track-head">
                <strong>Piste {t.audioIndex + 1}</strong>
                {t.title && <span className="muted">« {t.title} »</span>}
                <span className="small muted">
                  {[
                    t.codec,
                    t.channels ? `${t.channels} canal(aux)` : null,
                    t.sampleRate ? `${t.sampleRate / 1000} kHz` : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </div>
              <div className="track-role">
                <label>
                  Rôle{' '}
                  <select
                    value={roles[i]}
                    disabled={busy}
                    onChange={(e) => setRoles(roles.map((x, k) => (k === i ? e.target.value : x)))}
                    aria-label={`Rôle de la piste ${t.audioIndex + 1}`}
                  >
                    {TRACK_ROLES.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </label>
                <span className={`small ${t.confirmed ? 'ok' : 'warn'}`}>{roleOrigin(t)}</span>
              </div>
              <p className="small muted">{TRACK_ROLES.find((r) => r.value === roles[i])?.help}</p>
              <p className="small">
                {t.transcription
                  ? t.transcription.status === 'completed'
                    ? `Transcrite (${t.transcription.model})`
                    : `Transcription : ${t.transcription.status}`
                  : 'Non transcrite'}
                {' · '}
                {t.usedForTranscription
                  ? 'utilisée pour la transcription'
                  : 'non transcrite par défaut'}
                {t.usedForEditing ? ' · utilisée au montage' : ''}
              </p>
              <TrackListen recordingId={recording.id} audioIndex={t.audioIndex} pollMs={pollMs} />
            </li>
          ))}
        </ol>
      )}
      {tracks && (
        <div className="toolbar">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || (!changed && unconfirmed === 0)}
            onClick={() => void confirm()}
            data-testid="tracks-confirm"
          >
            {changed ? 'Enregistrer et confirmer les rôles' : 'Confirmer les rôles'}
          </button>
          {toTranscribe.length > 0 && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy || changed}
              onClick={() => void transcribeMissing()}
              data-testid="tracks-transcribe"
            >
              Transcrire les pistes de voix manquantes (
              {toTranscribe
                .map((i) => `${ROLE_LABEL[roles[i] ?? 'unknown'] ?? 'piste'} ${i + 1}`)
                .join(', ')}
              )
            </button>
          )}
        </div>
      )}
    </section>
  );
}
