/**
 * Section « Clips » d'un enregistrement (sous « Revue des propositions ») : audio exporté,
 * propositions acceptées et leur projet, projets en lecture seule (décision changée), état du
 * dernier rendu. Aucune publication : l'export s'arrête au fichier.
 */
import { useCallback, useEffect, useState } from 'react';
import { clipsApi, type ClipListItem } from '../../api';
import { formatDuration } from '../../format';
import { ClipEditor } from './ClipEditor';
import { SLOW_SOURCE_MS } from '../source-location';
import { ExportAudioPanel } from './ExportAudioPanel';
import { RawExport } from './RawExport';
import { DECISION_LABELS, errorMessage, RENDER_STATUS_LABELS } from './messages';

export function ClipsPanel({
  recordingId,
  refreshToken = 0,
  cloudProvider = null,
}: {
  recordingId: string;
  /** Change à chaque décision de la revue : la liste des propositions acceptées est relue. */
  refreshToken?: number;
  /** Service en ligne qui synchronise l'original (lectures possiblement très lentes). */
  cloudProvider?: string | null;
}) {
  // Création longue : la vérification de l'original lit le fichier (très lent s'il est en ligne).
  const [slow, setSlow] = useState(false);
  const [items, setItems] = useState<ClipListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [audioVersion, setAudioVersion] = useState(0);

  const load = useCallback(async () => {
    try {
      setItems((await clipsApi.list(recordingId)).items);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [recordingId]);
  /** Relit la liste (dernier rendu à jour) quand le panneau de rendu le signale. */
  const refreshList = useCallback(() => void load(), [load]);

  useEffect(() => {
    let alive = true;
    clipsApi.list(recordingId).then(
      (l) => alive && setItems(l.items),
      (err: unknown) => alive && setError(errorMessage(err)),
    );
    return () => {
      alive = false;
    };
  }, [recordingId, refreshToken]);

  const create = async (proposalId: string) => {
    setBusy(proposalId);
    setError(null);
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), SLOW_SOURCE_MS);
    try {
      const v = await clipsApi.create(proposalId, crypto.randomUUID());
      await load();
      setOpen(v.project.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      clearTimeout(timer);
      setSlow(false);
      setBusy(null);
    }
  };

  return (
    <section className="card" aria-label="Clips">
      <h2>Clips</h2>
      <p className="small muted">
        Montage simple des propositions acceptées. Aucune publication automatique : l’export
        s’arrête au fichier dans <code>storage/exports/</code>.
      </p>
      <ExportAudioPanel recordingId={recordingId} onChanged={() => setAudioVersion((n) => n + 1)} />
      {busy !== null && (
        <p className="small" role="status" data-testid="clip-create-status">
          Création du projet : l’original est relu pour garantir que le clip correspondra à la vidéo
          d’origine.
          {slow &&
            (cloudProvider
              ? ` C’est long : l’original est sur ${cloudProvider} et il est sans doute en cours de téléchargement. Pour la suite, rendez-le « disponible hors connexion ».`
              : ' C’est long : l’original est peut-être sur un disque lent, externe ou réseau.')}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {items?.length === 0 && (
        <p className="muted">Aucune proposition acceptée : validez-en une dans la revue.</p>
      )}
      {items && items.length > 0 && (
        <ul className="clip-list">
          {items.map((i) => {
            const pid = i.project?.id ?? null;
            return (
              <li key={`${i.proposal.id}-${pid ?? ''}`} data-testid={`clip-${i.proposal.id}`}>
                <strong>« {i.proposal.title} »</strong>{' '}
                <span className="muted small">
                  {formatDuration(i.proposal.srcEndMs - i.proposal.srcStartMs)}
                </span>{' '}
                {i.readOnly && (
                  <span className="badge state-rejected">
                    lecture seule — décision {DECISION_LABELS[i.decision] ?? i.decision}
                  </span>
                )}{' '}
                {i.inherited && <span className="badge">décision héritée</span>}{' '}
                {i.project?.lastRender && (
                  <span className="small" data-testid={`last-render-${i.proposal.id}`}>
                    dernier rendu : {i.project.lastRender.kind === 'final' ? 'export' : 'aperçu'}{' '}
                    {RENDER_STATUS_LABELS[i.project.lastRender.status] ??
                      i.project.lastRender.status}
                  </span>
                )}{' '}
                {pid && (
                  <a
                    className="button-link"
                    href={`#/editeur/${pid}`}
                    data-testid={`open-editor-${i.proposal.id}`}
                  >
                    {i.readOnly ? 'Consulter dans l’éditeur' : 'Ouvrir l’éditeur'}
                  </a>
                )}{' '}
                {pid ? (
                  <button
                    type="button"
                    aria-pressed={open === pid}
                    onClick={() => setOpen(open === pid ? null : pid)}
                  >
                    {open === pid ? 'Fermer' : i.readOnly ? 'Consulter' : 'Ouvrir le projet'}
                  </button>
                ) : (
                  !i.readOnly && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void create(i.proposal.id)}
                    >
                      {busy === i.proposal.id
                        ? 'Vérification de l’original…'
                        : 'Créer le projet de clip'}
                    </button>
                  )
                )}
                {!i.readOnly && <RawExport proposalId={i.proposal.id} />}
                {pid && open === pid && (
                  <ClipEditor
                    key={pid}
                    projectId={pid}
                    refreshKey={audioVersion}
                    onRenderChanged={refreshList}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
