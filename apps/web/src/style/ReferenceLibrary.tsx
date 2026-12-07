/**
 * Bibliothèque des vidéos de référence (Profils → Références vidéo).
 *
 * Import par l'explorateur natif (plusieurs MP4/MOV à la fois, ou une paire brut + montage),
 * cartes avec miniature, durée et état d'analyse, association à un profil, relance et retrait.
 * Tout est analysé localement ; une analyse ne modifie jamais un profil : elle fournit des
 * observations que le créateur choisit d'apprendre (brouillon), puis de valider.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api';
import { useHealth } from '../app/data';
import { Icon } from '../ui/Icon';
import {
  Badge,
  Button,
  Callout,
  EmptyState,
  Field,
  IconButton,
  Modal,
  Panel,
  Skeleton,
  useToast,
  type Tone,
} from '../ui/components';
import { styleApi, type FeatureDef, type ProfileSummary, type StyleReference } from './api';
import { formatDuration, referenceFindings } from './summary';

export const REFERENCE_STATUS: Record<
  StyleReference['status'],
  { label: string; tone: Tone; pulse?: boolean }
> = {
  pending: { label: 'En attente', tone: 'neutral' },
  analyzing: { label: 'En cours', tone: 'info', pulse: true },
  analyzed: { label: 'Terminée', tone: 'ok' },
  failed: { label: 'Erreur', tone: 'danger' },
};

interface ImportItem {
  key: string;
  fileName: string;
  status: 'pending' | 'importing' | 'done' | 'duplicate' | 'error';
  message?: string;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

function Thumbnail({ reference }: { reference: StyleReference }) {
  const [failed, setFailed] = useState(false);
  const vertical =
    reference.width !== null && reference.height !== null && reference.height > reference.width;
  return (
    <div className={`ref-thumb${vertical ? ' vertical' : ''}`}>
      {failed ? (
        <span className="ref-thumb-missing" title="Miniature indisponible (fichier déplacé ?)">
          <Icon name="film" size={28} />
        </span>
      ) : (
        <img
          src={styleApi.thumbnailUrl(reference.id)}
          alt=""
          loading="lazy"
          onError={() => setFailed(true)}
        />
      )}
      <span className="ref-duration" data-testid="reference-duration">
        {formatDuration(reference.durationMs)}
      </span>
      {reference.kind === 'pair' && <span className="ref-kind">Paire</span>}
    </div>
  );
}

function ReferenceCard({
  reference: r,
  profiles,
  catalog,
  busy,
  onAnalyze,
  onRemove,
  onAssign,
}: {
  reference: StyleReference;
  profiles: ProfileSummary[];
  catalog: { features: FeatureDef[] } | null;
  busy: boolean;
  onAnalyze: () => void;
  onRemove: () => void;
  onAssign: (profileId: string | null) => void;
}) {
  const st = REFERENCE_STATUS[r.status];
  const findings = referenceFindings(r, catalog);
  return (
    <article
      className="ref-card"
      data-testid="reference-card"
      data-status={r.status}
      aria-label={r.label}
    >
      <Thumbnail reference={r} />
      <div className="ref-body">
        <div className="ref-title-row">
          <strong className="ref-title" title={r.fileName}>
            {r.label}
          </strong>
          <Badge tone={st.tone} dot pulse={!!st.pulse}>
            {st.label}
          </Badge>
        </div>
        <p className="ref-meta">
          {r.kind === 'pair' ? `Montage + brut (${r.rawFileName})` : 'Vidéo montée'}
          {r.width && r.height ? ` · ${r.width}×${r.height}` : ''}
        </p>
        {r.error && (
          <p className="ref-error" role="alert">
            {r.error.message}
          </p>
        )}
        <label className="ref-profile">
          <span>Profil</span>
          <select
            aria-label={`Profil de ${r.label}`}
            value={r.profileId ?? ''}
            disabled={busy}
            onChange={(e) => onAssign(e.target.value || null)}
          >
            <option value="">(aucun profil)</option>
            {profiles
              .filter((p) => !p.archived)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
        </label>
        {r.status === 'analyzed' && (
          <details className="ref-findings">
            <summary>Ce qui a été mesuré</summary>
            <dl>
              {findings.map((f) => (
                <div key={f.label}>
                  <dt>{f.label}</dt>
                  <dd>{f.value}</dd>
                </div>
              ))}
            </dl>
            {r.analysis?.pair && (
              <p className="small">
                {r.analysis.pair.alignedShots}/{r.analysis.pair.totalShots} plans retrouvés dans le
                brut
                {r.analysis.pair.reliable
                  ? ''
                  : ' (alignement insuffisant : structure non déduite)'}
              </p>
            )}
            {r.analysis?.limits.map((l) => (
              <p key={l} className="small muted">
                {l}
              </p>
            ))}
          </details>
        )}
      </div>
      <div className="ref-actions">
        <IconButton
          icon="refresh"
          label={r.status === 'analyzed' ? 'Relancer l’analyse' : 'Analyser'}
          disabled={busy || r.status === 'analyzing'}
          onClick={onAnalyze}
        />
        <IconButton
          icon="trash"
          label={`Retirer ${r.label}`}
          disabled={busy || r.status === 'analyzing'}
          onClick={onRemove}
        />
      </div>
    </article>
  );
}

export function ReferenceLibrary({
  pollMs = 1500,
  defaultProfileId = 'gaming',
  onChanged,
}: {
  pollMs?: number;
  defaultProfileId?: string;
  /** Appelé après un changement (le profil affiché ailleurs peut se recharger). */
  onChanged?: () => void;
}) {
  const health = useHealth();
  const toast = useToast();
  const [refs, setRefs] = useState<StyleReference[] | null>(null);
  const [profiles, setProfiles] = useState<ProfileSummary[]>([]);
  const [catalog, setCatalog] = useState<{ features: FeatureDef[] } | null>(null);
  const [target, setTarget] = useState(defaultProfileId);
  const [filter, setFilter] = useState<string>('all');
  const [items, setItems] = useState<ImportItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<StyleReference | null>(null);
  const [manual, setManual] = useState({
    kind: 'edited' as 'edited' | 'pair',
    path: '',
    rawPath: '',
  });
  const busyRef = useRef(false);

  const pickerAvailable = health.kind === 'ok' && health.health.filePicker === true;

  const reload = useCallback(
    () =>
      Promise.all([styleApi.references(), styleApi.profiles()]).then(([r, p]) => {
        setRefs(r.references);
        setProfiles(p.profiles);
      }),
    [],
  );

  useEffect(() => {
    reload().catch((e: unknown) => setError(errorMessage(e)));
    styleApi.catalog().then(setCatalog, () => undefined);
  }, [reload]);

  // Suivi en direct tant qu'une analyse tourne (la file du serveur continue sans cette page).
  const analyzing = refs?.some((r) => r.status === 'analyzing') ?? false;
  useEffect(() => {
    if (!analyzing) return;
    const t = setInterval(() => {
      reload()
        .then(() => onChanged?.())
        .catch(() => undefined);
    }, pollMs);
    return () => clearInterval(t);
  }, [analyzing, pollMs, reload, onChanged]);

  /** Exécute une action exclusive (aucun double clic), recharge, signale l'erreur. */
  const act = async (fn: () => Promise<unknown>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      await reload().catch(() => undefined);
      onChanged?.();
      busyRef.current = false;
      setBusy(false);
    }
  };

  const importOne = async (
    body: { kind: 'edited' | 'pair'; path: string; rawPath?: string },
    key: string,
  ) => {
    setItems((l) => l.map((i) => (i.key === key ? { ...i, status: 'importing' } : i)));
    try {
      const r = await styleApi.importReference({ ...body, profileId: target || null });
      if (r.reference.status !== 'analyzing' && r.reference.status !== 'analyzed') {
        await styleApi.analyze(r.reference.id);
      }
      setItems((l) =>
        l.map((i) =>
          i.key === key
            ? r.created
              ? { ...i, status: 'done' }
              : { ...i, status: 'duplicate', message: 'Déjà dans la bibliothèque' }
            : i,
        ),
      );
      return true;
    } catch (e) {
      setItems((l) =>
        l.map((i) => (i.key === key ? { ...i, status: 'error', message: errorMessage(e) } : i)),
      );
      return false;
    }
  };

  const pickFailure = (e: unknown) =>
    e instanceof ApiError && e.code === 'TOOL_MISSING'
      ? `${e.message}.`
      : `Impossible d’ouvrir l’explorateur de fichiers : ${errorMessage(e)}`;

  const importEdited = () =>
    act(async () => {
      let picked;
      try {
        picked = await styleApi.pickFiles('edited');
      } catch (e) {
        throw new Error(pickFailure(e), { cause: e });
      }
      if (picked.cancelled) return;
      const stamp = Date.now();
      const batch: ImportItem[] = [
        ...picked.files.map((f, i) => ({
          key: `${stamp}-${i}`,
          fileName: f.fileName,
          status: 'pending' as const,
        })),
        ...picked.rejected.map((f, i) => ({
          key: `${stamp}-r${i}`,
          fileName: f.fileName,
          status: 'error' as const,
          message: `Ignoré : ${f.reason}`,
        })),
      ];
      setItems(batch);
      let ok = 0;
      for (const [i, f] of picked.files.entries()) {
        if (await importOne({ kind: 'edited', path: f.path }, `${stamp}-${i}`)) ok++;
      }
      if (ok)
        toast({ tone: 'ok', message: `${ok} référence(s) ajoutée(s), analyse locale lancée` });
    });

  const importPair = () =>
    act(async () => {
      let edited;
      let raw;
      try {
        edited = await styleApi.pickFiles('edited');
        if (edited.cancelled || !edited.files[0]) return;
        raw = await styleApi.pickFiles('raw');
        if (raw.cancelled || !raw.files[0]) return;
      } catch (e) {
        throw new Error(pickFailure(e), { cause: e });
      }
      const key = `${Date.now()}-p`;
      setItems([
        {
          key,
          fileName: `${edited.files[0].fileName} + ${raw.files[0].fileName}`,
          status: 'pending',
        },
      ]);
      if (
        await importOne(
          { kind: 'pair', path: edited.files[0].path, rawPath: raw.files[0].path },
          key,
        )
      ) {
        toast({ tone: 'ok', message: 'Paire ajoutée, analyse locale lancée' });
      }
    });

  const importManual = () =>
    act(async () => {
      const key = `${Date.now()}-m`;
      setItems([{ key, fileName: manual.path.trim(), status: 'pending' }]);
      const ok = await importOne(
        {
          kind: manual.kind,
          path: manual.path.trim(),
          ...(manual.kind === 'pair' ? { rawPath: manual.rawPath.trim() } : {}),
        },
        key,
      );
      if (ok) setManual({ ...manual, path: '', rawPath: '' });
    });

  const shown = useMemo(
    () =>
      (refs ?? []).filter((r) =>
        filter === 'all' ? true : filter === 'none' ? r.profileId === null : r.profileId === filter,
      ),
    [refs, filter],
  );
  const activeProfiles = profiles.filter((p) => !p.archived);
  const targetName = profiles.find((p) => p.id === target)?.name ?? 'aucun profil';
  const counts = useMemo(() => {
    const c = { analyzed: 0, analyzing: 0, failed: 0 };
    for (const r of refs ?? []) if (r.status in c) c[r.status as keyof typeof c]++;
    return c;
  }, [refs]);

  return (
    <Panel
      title="Références vidéo"
      subtitle="Des montages finis (les vôtres ou d’autres créateurs) pour apprendre COMMENT vous montez : rythme, plans, fondus, arrêts sur image, sonie. Jamais leur contenu."
      icon="film"
      data-testid="reference-library"
      actions={
        <>
          <Field label="Associer à" inline>
            <select
              aria-label="Profil des nouvelles références"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            >
              <option value="">(aucun profil)</option>
              {activeProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <Button
            variant="secondary"
            icon="layers"
            disabled={!pickerAvailable}
            loading={busy}
            onClick={() => void importPair()}
            title="Choisir la vidéo montée, puis sa vidéo brute"
          >
            Importer une paire
          </Button>
          <Button
            variant="primary"
            icon="upload"
            disabled={!pickerAvailable}
            loading={busy}
            onClick={() => void importEdited()}
          >
            Importer des vidéos
          </Button>
        </>
      }
    >
      <Callout tone="info" title="Analysé sur cet ordinateur, jamais appliqué en silence">
        Les vidéos restent à leur place (jamais copiées ni envoyées). Une analyse ne change aucun
        profil : dans l’onglet Profils, « Apprendre » propose un brouillon que vous validez,
        modifiez ou refusez ; vos réglages manuels ne sont jamais remplacés. Sous-titres, zooms,
        facecam et effets ne sont pas encore mesurables dans une référence.
      </Callout>

      {error && (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
      )}

      {!pickerAvailable && (
        <details className="ref-manual" data-testid="style-import" open={health.kind === 'ok'}>
          <summary>
            Saisir un chemin (la fenêtre de sélection n’est disponible que sous Windows)
          </summary>
          <div className="ref-manual-row">
            <select
              aria-label="Type de référence"
              value={manual.kind}
              onChange={(e) => setManual({ ...manual, kind: e.target.value as 'edited' | 'pair' })}
            >
              <option value="edited">Vidéo montée</option>
              <option value="pair">Paire brut + montage</option>
            </select>
            <input
              aria-label="Chemin de la vidéo montée"
              placeholder="C:\videos\montage.mp4"
              value={manual.path}
              onChange={(e) => setManual({ ...manual, path: e.target.value })}
            />
            {manual.kind === 'pair' && (
              <input
                aria-label="Chemin de la vidéo brute"
                placeholder="C:\videos\brut.mkv"
                value={manual.rawPath}
                onChange={(e) => setManual({ ...manual, rawPath: e.target.value })}
              />
            )}
            <Button
              disabled={
                busy || !manual.path.trim() || (manual.kind === 'pair' && !manual.rawPath.trim())
              }
              onClick={() => void importManual()}
            >
              Importer et analyser pour « {targetName} »
            </Button>
          </div>
        </details>
      )}

      {items.length > 0 && (
        <ul className="ref-import-list" data-testid="reference-imports" aria-live="polite">
          {items.map((i) => (
            <li key={i.key} data-status={i.status}>
              <Icon
                name={i.status === 'error' ? 'alert' : i.status === 'importing' ? 'clock' : 'check'}
                size={15}
              />
              <span className="ref-import-name">{i.fileName}</span>
              <span className="muted small">
                {
                  {
                    pending: 'en attente',
                    importing: 'import…',
                    done: 'ajoutée, analyse lancée',
                    duplicate: i.message,
                    error: i.message,
                  }[i.status]
                }
              </span>
            </li>
          ))}
        </ul>
      )}

      <div className="ref-toolbar">
        <Field label="Afficher" inline>
          <select
            aria-label="Filtrer par profil"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          >
            <option value="all">Toutes ({refs?.length ?? 0})</option>
            <option value="none">Sans profil</option>
            {activeProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
        <span className="muted small" data-testid="reference-counts">
          {counts.analyzed} terminée(s) · {counts.analyzing} en cours · {counts.failed} en erreur
        </span>
      </div>

      {refs === null ? (
        <Skeleton height={180} />
      ) : shown.length === 0 ? (
        <EmptyState icon="film" title="Aucune vidéo de référence">
          {refs.length
            ? 'Aucune référence pour ce filtre.'
            : 'Importez quelques montages représentatifs (MP4 ou MOV) : leur style sera mesuré localement, puis proposé dans un brouillon de profil.'}
        </EmptyState>
      ) : (
        <div className="ref-grid" data-testid="style-references">
          {shown.map((r) => (
            <ReferenceCard
              key={r.id}
              reference={r}
              profiles={profiles}
              catalog={catalog}
              busy={busy}
              onAnalyze={() => void act(() => styleApi.analyze(r.id))}
              onRemove={() => setRemoving(r)}
              onAssign={(profileId) =>
                void act(() => styleApi.updateReference(r.id, { profileId }))
              }
            />
          ))}
        </div>
      )}

      {removing && (
        <Modal
          title="Retirer cette référence ?"
          tone="danger"
          onClose={() => setRemoving(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setRemoving(null)}>
                Annuler
              </Button>
              <Button
                variant="danger"
                icon="trash"
                onClick={() => {
                  const r = removing;
                  setRemoving(null);
                  void act(async () => {
                    await styleApi.remove(r.id);
                    toast({ tone: 'ok', message: `« ${r.label} » retirée de la bibliothèque` });
                  });
                }}
              >
                Retirer
              </Button>
            </>
          }
        >
          <p>
            « {removing.label} » quitte la bibliothèque. Le fichier vidéo n’est ni modifié ni
            supprimé de votre ordinateur. Les versions de profil déjà apprises restent inchangées.
          </p>
        </Modal>
      )}
    </Panel>
  );
}
