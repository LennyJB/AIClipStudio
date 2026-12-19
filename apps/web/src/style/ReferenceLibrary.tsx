/**
 * Bibliothèque des vidéos de référence (Profils → Références vidéo).
 *
 * Import par un VRAI sélecteur de fichiers du navigateur (`<input type="file">`) : les vidéos
 * montées choisies sont téléversées (copiées dans le stockage d'AI Clip Studio, l'original n'est
 * jamais modifié), avec progression, puis analysées localement. La vidéo brute est facultative :
 * associable plus tard, éventuellement réduite à un extrait, retirable sans toucher la référence.
 * Une analyse ne modifie jamais un profil : elle fournit des observations que le créateur choisit
 * d'apprendre (brouillon), puis de valider.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../api';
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
  ProgressBar,
  Skeleton,
  useToast,
  type Tone,
} from '../ui/components';
import {
  styleApi,
  type FeatureDef,
  type ProfileSummary,
  type ReferenceStorage,
  type StyleReference,
} from './api';
import { formatDuration, referenceFindings } from './summary';
import { VisionPanel } from './VisionPanel';
import { checkFile, formatBytes, formatTimecode, parseTimecode } from './upload';

export const REFERENCE_STATUS: Record<
  StyleReference['status'],
  { label: string; tone: Tone; pulse?: boolean }
> = {
  pending: { label: 'En attente', tone: 'neutral' },
  analyzing: { label: 'En cours', tone: 'info', pulse: true },
  analyzed: { label: 'Terminée', tone: 'ok' },
  failed: { label: 'Erreur', tone: 'danger' },
};

/** Formats proposés par défaut (remplacés par ceux annoncés par le serveur). */
const EDITED_EXTENSIONS = ['.mp4', '.mov', '.m4v'];
const RAW_EXTENSIONS = ['.mkv', '.mp4', '.mov', '.m4v', '.ts'];
const acceptOf = (exts: readonly string[]) => exts.join(',');

interface Selected {
  key: string;
  file: File;
  /** Raison du refus côté navigateur (format, taille) ; null : prêt à importer. */
  problem: string | null;
  phase: 'ready' | 'uploading' | 'analyzing' | 'done' | 'duplicate' | 'error' | 'cancelled';
  /** 0..1 : envoi puis analyse ; null : inconnu. */
  progress: number | null;
  loaded: number;
  message?: string;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isCancel = (e: unknown) => e instanceof ApiError && e.code === 'CANCELLED';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function Thumbnail({ reference }: { reference: StyleReference }) {
  const [failed, setFailed] = useState(false);
  const vertical =
    reference.width !== null && reference.height !== null && reference.height > reference.width;
  return (
    <div className={`ref-thumb${vertical ? ' vertical' : ''}`}>
      {failed ? (
        <span className="ref-thumb-missing" title="Miniature indisponible (fichier introuvable ?)">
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

function rawSummary(r: StyleReference): string {
  const raw = r.raw;
  if (!raw) return '';
  const parts = [raw.fileName ?? r.rawFileName ?? 'vidéo brute'];
  if (raw.offsetMs !== null && raw.durationMs !== null) {
    parts.push(
      `extrait ${formatTimecode(raw.offsetMs)} → ${formatTimecode(raw.offsetMs + raw.durationMs)}`,
    );
  } else if (raw.storage === 'managed') {
    parts.push('fichier entier');
  }
  if (raw.sizeBytes !== null) parts.push(formatBytes(raw.sizeBytes));
  if (raw.storage === 'external') parts.push('fichier lié (ancien import)');
  return parts.join(' · ');
}

function ReferenceCard({
  reference: r,
  profiles,
  catalog,
  busy,
  onAnalyze,
  onRemove,
  onAssign,
  onAttachRaw,
  onRemoveRaw,
}: {
  reference: StyleReference;
  profiles: ProfileSummary[];
  catalog: { features: FeatureDef[] } | null;
  busy: boolean;
  onAnalyze: () => void;
  onRemove: () => void;
  onAssign: (profileId: string | null) => void;
  onAttachRaw: () => void;
  onRemoveRaw: () => void;
}) {
  const st = REFERENCE_STATUS[r.status];
  const findings = referenceFindings(r, catalog);
  const locked = busy || r.status === 'analyzing';
  const hasRaw = r.kind === 'pair';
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
          Vidéo montée
          {r.width && r.height ? ` · ${r.width}×${r.height}` : ''}
          {r.sizeBytes ? ` · ${formatBytes(r.sizeBytes)}` : ''}
          {r.storage === 'external' ? ' · fichier lié (ancien import)' : ''}
        </p>
        <div className="ref-raw" data-testid="reference-raw">
          {hasRaw ? (
            <>
              <span className="ref-raw-text" title={rawSummary(r)}>
                <Icon name="layers" size={13} /> Brute : {rawSummary(r)}
              </span>
              <Button size="sm" variant="ghost" disabled={locked} onClick={onRemoveRaw}>
                Retirer la vidéo brute
              </Button>
            </>
          ) : (
            <>
              <span className="ref-raw-text muted">Vidéo brute : aucune (facultative)</span>
              <Button
                size="sm"
                variant="ghost"
                icon="upload"
                disabled={locked}
                onClick={onAttachRaw}
              >
                Associer une vidéo brute
              </Button>
            </>
          )}
        </div>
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
        <VisionPanel referenceId={r.id} disabled={locked} catalog={catalog} />
      </div>
      <div className="ref-actions">
        {hasRaw && (
          <IconButton
            icon="upload"
            label={`Remplacer la vidéo brute de ${r.label}`}
            disabled={locked}
            onClick={onAttachRaw}
          />
        )}
        <IconButton
          icon="refresh"
          label={r.status === 'analyzed' ? 'Relancer l’analyse' : 'Analyser'}
          disabled={locked}
          onClick={onAnalyze}
        />
        <IconButton
          icon="trash"
          label={`Retirer ${r.label}`}
          disabled={locked}
          onClick={onRemove}
        />
      </div>
    </article>
  );
}

/** Suit l'analyse lancée (progression du traitement serveur) jusqu'à sa fin. */
async function followAnalysis(
  jobId: string,
  pollMs: number,
  onProgress: (p: number) => void,
  alive: () => boolean,
): Promise<'succeeded' | 'failed'> {
  for (;;) {
    if (!alive()) return 'succeeded';
    const { job } = await api.job(jobId);
    onProgress(job.progress);
    if (job.status === 'succeeded') return 'succeeded';
    if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'interrupted') {
      if (job.error) throw new Error(job.error.message);
      return 'failed';
    }
    await sleep(pollMs);
  }
}

/** Fenêtre d'association d'une vidéo brute (fichier entier ou extrait). */
function RawDialog({
  reference,
  storage,
  onClose,
  onDone,
}: {
  reference: StyleReference;
  storage: ReferenceStorage | null;
  onClose: () => void;
  onDone: (r: StyleReference) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [durationMs, setDurationMs] = useState<number | null>(null);
  const [mode, setMode] = useState<'excerpt' | 'full'>('excerpt');
  const [start, setStart] = useState('0:00');
  const [end, setEnd] = useState('');
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [phase, setPhase] = useState<'idle' | 'uploading' | 'processing'>('idle');
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const exts = storage?.rawExtensions ?? RAW_EXTENSIONS;
  const problem = file ? checkFile(file, exts, storage?.maxUploadBytes ?? null) : null;

  // Durée lue LOCALEMENT par le navigateur (aucun envoi) quand il sait lire ce format.
  useEffect(() => {
    if (!file) return;
    let url: string | null = null;
    try {
      url = URL.createObjectURL(file);
    } catch {
      return;
    }
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.onloadedmetadata = () => {
      if (Number.isFinite(v.duration) && v.duration > 0) {
        const ms = Math.round(v.duration * 1000);
        setDurationMs(ms);
        setEnd((e) => e || formatTimecode(Math.min(ms, (reference.durationMs ?? 60_000) * 3)));
      }
    };
    v.src = url;
    return () => {
      v.removeAttribute('src');
      if (url) URL.revokeObjectURL(url);
    };
  }, [file, reference.durationMs]);

  const startMs = parseTimecode(start);
  const endMs = parseTimecode(end);
  const excerptProblem =
    mode !== 'excerpt'
      ? null
      : startMs === null || endMs === null
        ? 'Début et fin au format m:ss ou h:mm:ss'
        : endMs - startMs < 1000
          ? 'L’extrait doit durer au moins 1 s'
          : durationMs !== null && startMs >= durationMs
            ? 'Le début dépasse la durée de la vidéo'
            : null;
  const keptBytes =
    file &&
    mode === 'excerpt' &&
    durationMs &&
    startMs !== null &&
    endMs !== null &&
    !excerptProblem
      ? Math.round((file.size * (Math.min(endMs, durationMs) - startMs)) / durationMs)
      : (file?.size ?? null);
  const canSend = !!file && !problem && !excerptProblem && phase === 'idle';

  const send = async () => {
    if (!file || !canSend) return;
    setError(null);
    setPhase('uploading');
    abort.current = new AbortController();
    try {
      const res = await styleApi.attachRaw(
        reference.id,
        file,
        mode === 'excerpt' ? { startMs: startMs!, endMs: endMs! } : null,
        {
          signal: abort.current.signal,
          onProgress: (p) => {
            setProgress(p);
            if (p.loaded >= p.total) setPhase('processing');
          },
        },
      );
      onDone(res.reference);
    } catch (e) {
      setPhase('idle');
      setProgress(null);
      setError(isCancel(e) ? 'Envoi annulé : rien n’a été conservé.' : errorMessage(e));
    }
  };

  return (
    <Modal
      title="Associer une vidéo brute"
      width={600}
      onClose={() => {
        abort.current?.abort();
        onClose();
      }}
      footer={
        <>
          <Button
            variant="ghost"
            onClick={() => {
              abort.current?.abort();
              onClose();
            }}
          >
            {phase === 'idle' ? 'Fermer' : 'Annuler l’envoi'}
          </Button>
          <Button
            variant="primary"
            icon="upload"
            disabled={!canSend}
            loading={phase !== 'idle'}
            onClick={() => void send()}
          >
            Associer et analyser
          </Button>
        </>
      }
    >
      <div className="ref-raw-dialog" data-testid="raw-dialog">
        <p className="small">
          Facultatif. Avec la vidéo brute (le live d’origine), l’analyse retrouve chaque plan du
          montage dans le brut : coupes éditoriales, part conservée. Pour un live de plusieurs Go,
          gardez seulement le passage d’où vient « {reference.label} ».
        </p>
        <input
          ref={input}
          type="file"
          className="visually-hidden"
          aria-label="Vidéo brute"
          accept={acceptOf(exts)}
          onChange={(e) => {
            setFile(e.target.files?.[0] ?? null);
            setDurationMs(null);
            setEnd('');
            setError(null);
          }}
        />
        <div className="ref-pick-row">
          <Button
            variant="secondary"
            icon="folder"
            disabled={phase !== 'idle'}
            onClick={() => input.current?.click()}
          >
            Parcourir les fichiers
          </Button>
          <span className="ref-pick-name" data-testid="raw-file-name">
            {file ? `${file.name} · ${formatBytes(file.size)}` : 'Aucun fichier sélectionné'}
          </span>
        </div>
        {problem && (
          <Callout tone="danger" role="alert">
            {problem}
          </Callout>
        )}
        {file && !problem && (
          <fieldset className="ref-excerpt" disabled={phase !== 'idle'}>
            <legend>Que conserver ?</legend>
            <label>
              <input
                type="radio"
                name="raw-mode"
                checked={mode === 'excerpt'}
                onChange={() => setMode('excerpt')}
              />
              Seulement un extrait (recommandé pour un live)
            </label>
            {mode === 'excerpt' && (
              <div className="ref-excerpt-times">
                <Field label="Début">
                  <input
                    aria-label="Début de l’extrait"
                    value={start}
                    onChange={(e) => setStart(e.target.value)}
                    placeholder="1:02:00"
                  />
                </Field>
                <Field label="Fin">
                  <input
                    aria-label="Fin de l’extrait"
                    value={end}
                    onChange={(e) => setEnd(e.target.value)}
                    placeholder="1:10:00"
                  />
                </Field>
              </div>
            )}
            <label>
              <input
                type="radio"
                name="raw-mode"
                checked={mode === 'full'}
                onChange={() => setMode('full')}
              />
              La vidéo entière
            </label>
            <p className="small muted" data-testid="raw-estimate">
              {durationMs !== null ? `Durée : ${formatTimecode(durationMs)} · ` : ''}
              Espace conservé : {keptBytes !== null ? `≈ ${formatBytes(keptBytes)}` : 'inconnu'}
              {mode === 'excerpt'
                ? ` · le fichier entier (${formatBytes(file.size)}) est transmis puis seul l’extrait est gardé`
                : ''}
              {storage?.freeBytes !== null && storage?.freeBytes !== undefined
                ? ` · libre : ${formatBytes(storage.freeBytes)}`
                : ''}
            </p>
            {excerptProblem && (
              <p className="ref-error" role="alert">
                {excerptProblem}
              </p>
            )}
          </fieldset>
        )}
        {phase !== 'idle' && (
          <ProgressBar
            label="Envoi de la vidéo brute"
            value={phase === 'processing' ? null : progress ? progress.loaded / progress.total : 0}
            showValue
          />
        )}
        {phase === 'processing' && (
          <p className="small muted">Fichier reçu : vérification et extraction en cours…</p>
        )}
        {error && (
          <Callout tone="danger" role="alert">
            {error}
          </Callout>
        )}
      </div>
    </Modal>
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
  const toast = useToast();
  const [refs, setRefs] = useState<StyleReference[] | null>(null);
  const [profiles, setProfiles] = useState<ProfileSummary[]>([]);
  const [catalog, setCatalog] = useState<{ features: FeatureDef[] } | null>(null);
  const [storage, setStorage] = useState<ReferenceStorage | null>(null);
  const [target, setTarget] = useState(defaultProfileId);
  const [filter, setFilter] = useState<string>('all');
  const [selected, setSelected] = useState<Selected[]>([]);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<StyleReference | null>(null);
  const [removingRaw, setRemovingRaw] = useState<StyleReference | null>(null);
  const [rawFor, setRawFor] = useState<StyleReference | null>(null);
  const busyRef = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    // Remis à vrai à chaque montage : en développement, StrictMode monte, démonte puis remonte.
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const exts = storage?.editedExtensions ?? EDITED_EXTENSIONS;
  const maxBytes = storage?.maxUploadBytes ?? null;

  const reload = useCallback(
    () =>
      Promise.all([styleApi.references(), styleApi.profiles()]).then(([r, p]) => {
        setRefs(r.references);
        setProfiles(p.profiles);
        styleApi.storage().then(setStorage, () => undefined);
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

  const choose = (files: FileList | null) => {
    if (!files?.length) return;
    const stamp = Date.now();
    setSelected((prev) => [
      // Une nouvelle sélection remplace celle qui n'a pas encore été importée.
      ...prev.filter((s) => s.phase !== 'ready'),
      ...Array.from(files).map((file, i) => ({
        key: `${stamp}-${i}`,
        file,
        problem: checkFile(file, exts, maxBytes),
        phase: 'ready' as const,
        progress: null,
        loaded: 0,
      })),
    ]);
  };

  const patch = (key: string, p: Partial<Selected>) =>
    setSelected((l) => l.map((s) => (s.key === key ? { ...s, ...p } : s)));

  const ready = selected.filter((s) => s.phase === 'ready' && !s.problem);
  const readyBytes = ready.reduce((n, s) => n + s.file.size, 0);
  const spaceProblem =
    storage?.freeBytes !== null &&
    storage?.freeBytes !== undefined &&
    readyBytes + storage.marginBytes > storage.freeBytes
      ? `Espace disque insuffisant : ${formatBytes(readyBytes)} à copier, ${formatBytes(storage.freeBytes)} libres (marge de ${formatBytes(storage.marginBytes)} conservée).`
      : null;

  const importSelected = async () => {
    if (running || !ready.length || spaceProblem) return;
    setRunning(true);
    setError(null);
    const ctrl = new AbortController();
    abort.current = ctrl;
    let ok = 0;
    for (const s of ready) {
      if (ctrl.signal.aborted) {
        patch(s.key, { phase: 'cancelled', message: 'Annulé avant l’envoi' });
        continue;
      }
      patch(s.key, { phase: 'uploading', progress: 0 });
      try {
        const res = await styleApi.uploadReference(s.file, target || null, {
          signal: ctrl.signal,
          onProgress: (p) => patch(s.key, { progress: p.loaded / p.total, loaded: p.loaded }),
        });
        await reload().catch(() => undefined);
        if (!res.created) {
          patch(s.key, { phase: 'duplicate', progress: 1, message: 'Déjà dans la bibliothèque' });
          continue;
        }
        patch(s.key, { phase: 'analyzing', progress: 0 });
        const { job } = await styleApi.analyze(res.reference.id);
        await reload().catch(() => undefined);
        const end = await followAnalysis(
          job.id,
          pollMs,
          (p) => patch(s.key, { progress: p }),
          () => mounted.current,
        );
        patch(
          s.key,
          end === 'succeeded'
            ? { phase: 'done', progress: 1 }
            : { phase: 'error', message: 'Analyse interrompue : relancez-la depuis la carte' },
        );
        ok++;
      } catch (e) {
        patch(
          s.key,
          isCancel(e)
            ? { phase: 'cancelled', message: 'Envoi annulé : rien n’a été conservé' }
            : { phase: 'error', message: errorMessage(e) },
        );
      }
    }
    abort.current = null;
    if (input.current) input.current.value = '';
    await reload().catch(() => undefined);
    onChanged?.();
    if (mounted.current) {
      setRunning(false);
      if (ok) toast({ tone: 'ok', message: `${ok} référence(s) importée(s) et analysée(s)` });
    }
  };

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

  const PHASE: Record<Selected['phase'], string> = {
    ready: 'prête',
    uploading: 'envoi',
    analyzing: 'analyse locale',
    done: 'importée et analysée',
    duplicate: '',
    error: '',
    cancelled: '',
  };

  return (
    <Panel
      title="Références vidéo"
      subtitle="Des montages finis (les vôtres ou d’autres créateurs) pour apprendre COMMENT vous montez : rythme, plans, fondus, arrêts sur image, sonie. Jamais leur contenu."
      icon="film"
      data-testid="reference-library"
    >
      <Callout tone="info" title="Copiées dans AI Clip Studio, analysées sur cet ordinateur">
        Les vidéos choisies sont copiées dans le stockage d’AI Clip Studio : vos fichiers d’origine
        ne sont jamais modifiés ni supprimés, et aucune vidéo n’est envoyée sur Internet. Une
        analyse ne change aucun profil : dans l’onglet Profils, « Apprendre » propose un brouillon
        que vous validez, modifiez ou refusez. Sous-titres et facecam ne sont mesurables que par
        l’analyse visuelle (Claude, payante) : quelques images envoyées seulement après votre accord
        explicite, coût affiché avant. Zooms et effets ne sont pas mesurables dans une référence.
      </Callout>

      <section
        className="ref-upload"
        data-testid="reference-upload"
        aria-label="Importer des vidéos"
      >
        <div className="ref-upload-head">
          <Field label="Associer à" inline>
            <select
              aria-label="Profil des nouvelles références"
              value={target}
              disabled={running}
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
          <input
            ref={input}
            type="file"
            multiple
            className="visually-hidden"
            aria-label="Vidéos de référence montées"
            accept={acceptOf(exts)}
            onChange={(e) => choose(e.target.files)}
          />
          <Button
            variant="secondary"
            icon="folder"
            disabled={running}
            onClick={() => input.current?.click()}
            title={`Formats : ${exts.map((e) => e.slice(1).toUpperCase()).join(', ')}${maxBytes ? ` · ${formatBytes(maxBytes)} au plus par fichier` : ''}`}
          >
            Parcourir les fichiers
          </Button>
          <Button
            variant="primary"
            icon="upload"
            disabled={running || !ready.length || !!spaceProblem}
            loading={running}
            title={`Importer pour « ${targetName} »`}
            onClick={() => void importSelected()}
          >
            Importer et analyser
          </Button>
          {running && (
            <Button variant="ghost" onClick={() => abort.current?.abort()}>
              Annuler
            </Button>
          )}
        </div>
        <p className="small muted" data-testid="reference-selection">
          {selected.length === 0
            ? `Aucun fichier sélectionné · ${exts.map((e) => e.slice(1).toUpperCase()).join(', ')}${maxBytes ? `, ${formatBytes(maxBytes)} au plus par fichier` : ''}`
            : `${ready.length} vidéo(s) prête(s) · ${formatBytes(readyBytes)} · pour « ${targetName} »`}
        </p>
        {spaceProblem && (
          <Callout tone="danger" role="alert">
            {spaceProblem}
          </Callout>
        )}
        {selected.length > 0 && (
          <ul className="ref-import-list" data-testid="reference-imports" aria-live="polite">
            {selected.map((s) => {
              const status = s.problem ? 'error' : s.phase;
              return (
                <li key={s.key} data-status={status}>
                  <Icon
                    name={
                      status === 'error' || status === 'cancelled'
                        ? 'alert'
                        : status === 'done' || status === 'duplicate'
                          ? 'check'
                          : 'film'
                    }
                    size={15}
                  />
                  <span className="ref-import-name" title={s.file.name}>
                    {s.file.name}
                  </span>
                  <span className="muted small">{formatBytes(s.file.size)}</span>
                  {(s.phase === 'uploading' || s.phase === 'analyzing') && (
                    <ProgressBar
                      className="ref-import-progress"
                      label={`${s.phase === 'uploading' ? 'Envoi' : 'Analyse'} de ${s.file.name}`}
                      value={s.progress}
                      tone={s.phase === 'analyzing' ? 'info' : 'accent'}
                      showValue
                    />
                  )}
                  <span className="small ref-import-state">
                    {s.problem ??
                      (s.phase === 'uploading'
                        ? `envoi ${formatBytes(s.loaded)} / ${formatBytes(s.file.size)}`
                        : (s.message ?? PHASE[s.phase]))}
                  </span>
                  {s.phase === 'ready' && (
                    <IconButton
                      icon="x"
                      label={`Désélectionner ${s.file.name}`}
                      onClick={() => setSelected((l) => l.filter((x) => x.key !== s.key))}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {running && (
          <p className="small muted">
            Gardez cet onglet ouvert pendant l’envoi. Les analyses se poursuivent ensuite sur le
            serveur, même si vous changez de page.
          </p>
        )}
      </section>

      {error && (
        <Callout tone="danger" role="alert">
          {error}
        </Callout>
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
        {storage && (
          <span className="muted small ref-storage" data-testid="reference-storage">
            <Icon name="server" size={13} /> Espace occupé : {formatBytes(storage.totalBytes)}{' '}
            (montées {formatBytes(storage.editedBytes)} · brutes {formatBytes(storage.rawBytes)})
            {storage.freeBytes !== null ? ` · libre : ${formatBytes(storage.freeBytes)}` : ''}
          </span>
        )}
      </div>

      {refs === null ? (
        <Skeleton height={180} />
      ) : shown.length === 0 ? (
        <EmptyState icon="film" title="Aucune vidéo de référence">
          {refs.length
            ? 'Aucune référence pour ce filtre.'
            : 'Choisissez quelques montages représentatifs (MP4 ou MOV) avec « Parcourir les fichiers » : leur style sera mesuré localement, puis proposé dans un brouillon de profil.'}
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
              onAttachRaw={() => setRawFor(r)}
              onRemoveRaw={() => setRemovingRaw(r)}
            />
          ))}
        </div>
      )}

      {rawFor && (
        <RawDialog
          reference={rawFor}
          storage={storage}
          onClose={() => setRawFor(null)}
          onDone={(ref) => {
            setRawFor(null);
            void act(async () => {
              await styleApi.analyze(ref.id);
              toast({ tone: 'ok', message: 'Vidéo brute associée, analyse locale lancée' });
            });
          }}
        />
      )}

      {removingRaw && (
        <Modal
          title="Retirer la vidéo brute ?"
          tone="danger"
          onClose={() => setRemovingRaw(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setRemovingRaw(null)}>
                Annuler
              </Button>
              <Button
                variant="danger"
                icon="trash"
                onClick={() => {
                  const r = removingRaw;
                  setRemovingRaw(null);
                  void act(async () => {
                    await styleApi.removeRaw(r.id);
                    await styleApi.analyze(r.id);
                    toast({ tone: 'ok', message: 'Vidéo brute retirée, référence ré-analysée' });
                  });
                }}
              >
                Retirer la vidéo brute
              </Button>
            </>
          }
        >
          <p>
            La copie de la vidéo brute ({rawSummary(removingRaw)}) est supprimée du stockage d’AI
            Clip Studio. « {removingRaw.label} » reste dans la bibliothèque et sera ré-analysée
            seule. Votre fichier d’origine n’est pas touché.
          </p>
        </Modal>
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
            « {removing.label} » quitte la bibliothèque
            {removing.storage === 'managed'
              ? ' et ses copies dans le stockage d’AI Clip Studio sont supprimées'
              : ''}
            . Votre fichier vidéo d’origine n’est ni modifié ni supprimé de votre ordinateur. Les
            versions de profil déjà apprises restent inchangées.
          </p>
        </Modal>
      )}
    </Panel>
  );
}
