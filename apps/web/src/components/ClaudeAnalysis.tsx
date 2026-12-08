import { useCallback, useEffect, useState } from 'react';
import {
  api,
  claudeApi,
  isAwaitingReview,
  type AnalysisProgress,
  type AnalysisPublicConfig,
  type CallsSummary,
  type ClaudeRun,
  type Job,
  type Proposal,
  type RunRequest,
} from '../api';
import { formatSourceMs, formatUsd, JOB_STATUS_LABELS } from '../format';

interface Props {
  recordingId: string;
  pollMs?: number;
}

/** Libellés de l'état calculé par le serveur (mêmes termes que le parcours). */
const PHASE_LABELS: Record<AnalysisProgress['phase'], string> = {
  todo: 'à faire',
  running: 'en cours',
  awaiting_review: 'en pause : requêtes Opus à relire avant tout envoi',
  partial: 'partiellement analysée',
  done: 'terminée',
  stopped: 'arrêtée',
  error: 'en erreur',
};

const RUN_STATUS: Record<string, string> = {
  pending: 'en attente',
  awaiting_review: 'en pause : requêtes Opus à relire avant tout envoi',
  running: 'en cours',
  completed: 'terminée',
  budget_exhausted: 'partiellement analysée : plafond atteint (résultats conservés)',
  failed: 'en échec',
  interrupted: 'interrompue (résultats conservés)',
  cancelled: 'annulée',
};

/**
 * Analyse PAYANTE avec Claude : confirmation obligatoire du plafond, suivi, résultats.
 * Les clips et les moments secondaires sont séparés ; pertinence et fiabilité distinctes.
 */
export function ClaudeAnalysis({ recordingId, pollMs = 1000 }: Props) {
  const [config, setConfig] = useState<AnalysisPublicConfig | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [run, setRun] = useState<ClaudeRun | null>(null);
  const [windows, setWindows] = useState<
    { id: string; status: string; origin: string; costUsd: number }[]
  >([]);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [calls, setCalls] = useState<CallsSummary | null>(null);
  const [progress, setProgress] = useState<AnalysisProgress | null>(null);
  const [requests, setRequests] = useState<RunRequest[]>([]);
  const [reviewed, setReviewed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([claudeApi.config(), claudeApi.runs(recordingId)]).then(
      ([c, r]) => {
        if (cancelled) return;
        setConfig(c);
        const last = r.runs.find((x) => x.mode === 'claude');
        if (last) setRunId(last.id);
      },
      (err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [recordingId]);

  const load = useCallback(async (id: string) => {
    const [r, p, c, q, g] = await Promise.all([
      claudeApi.run(id),
      claudeApi.proposals(id),
      claudeApi.calls(id),
      claudeApi.requests(id),
      claudeApi.progress(id).catch(() => null),
    ]);
    return { r, p, c, q, g };
  }, []);

  const busy = job !== null && (job.status === 'queued' || job.status === 'running');
  useEffect(() => {
    if (!runId) return;
    let cancelled = false;
    const refresh = () =>
      load(runId).then(
        ({ r, p, c, q, g }) => {
          if (cancelled) return;
          setProgress(g?.progress ?? null);
          setRun(r.run);
          setWindows(r.windows);
          setProposals(p.proposals);
          setCalls(c);
          setRequests(q.requests);
        },
        (err: unknown) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        },
      );
    void refresh();
    if (!busy)
      return () => {
        cancelled = true;
      };
    const timer = setInterval(() => {
      if (job)
        api.job(job.id).then(
          (j) => !cancelled && setJob(j.job),
          () => undefined,
        );
      void refresh();
    }, pollMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [runId, busy, job, pollMs, load]);

  const approve = async () => {
    if (!run) return;
    setError(null);
    try {
      const res = await claudeApi.approveReview(run.id, run.budgetUsd);
      setJob(res.job);
      setReviewed(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const continueRun = async (extraBudgetUsd: number, acceptBudgetUsd: number) => {
    if (!run) return;
    setError(null);
    try {
      const res = await claudeApi.continue(run.id, extraBudgetUsd, acceptBudgetUsd);
      setJob(res.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const start = async () => {
    if (!config) return;
    setError(null);
    try {
      const res = await claudeApi.start(recordingId, config.budgetUsd);
      setRunId(res.run.id);
      setJob(res.job);
      setAccepted(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!config) return null;
  const clips = proposals.filter((p) => p.tier === 'clip');
  const secondary = proposals.filter((p) => p.tier === 'secondary');
  const count = (s: string) => windows.filter((w) => w.status === s).length;

  return (
    <div aria-label="Analyse avec Claude">
      <h3>Analyse avec Claude (payante)</h3>
      {!config.claudeConfigured ? (
        <p className="muted">
          Clé ANTHROPIC_API_KEY absente : seule la préparation locale est possible.
        </p>
      ) : (
        <>
          <p className="muted">
            Repérage {config.models.triage}, analyse {config.models.deep} (effort {config.effort}).
            Un clip exige une pertinence ≥ {config.minRelevance} et une fiabilité ≥{' '}
            {config.minReliability}. Zéro clip est un résultat normal.
          </p>
          <label>
            <input
              type="checkbox"
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
            />{' '}
            J’accepte un plafond de réservation de {formatUsd(config.budgetUsd)} pour cette analyse
          </label>{' '}
          <p className="muted">
            Aucun appel n’est envoyé si son pire cas estimé ne tient pas sous ce plafond. Ce n’est
            pas une garantie absolue sur la facture : si le comptage des jetons ou les tarifs sont
            inexacts, le coût réel peut le dépasser légèrement ; l’analyse s’arrête alors et le
            dépassement est affiché.
          </p>
          <button type="button" disabled={!accepted || busy} onClick={() => void start()}>
            {busy ? 'Analyse en cours…' : 'Lancer l’analyse avec Claude'}
          </button>
        </>
      )}
      {job && (
        <p role="status" className="muted">
          Traitement : {JOB_STATUS_LABELS[job.status] ?? job.status} —{' '}
          {Math.round(job.progress * 100)} %
        </p>
      )}
      {error && <p className="error">{error}</p>}

      {run && isAwaitingReview(run) && (
        <section aria-label="Relecture des requêtes Opus">
          <h4>Repérage terminé : en attente de ta relecture</h4>
          <p>
            Aucune requête n’a encore été envoyée à Opus. Les{' '}
            {run.config?.review?.deepRequests ?? '…'} requête(s) exactes sont enregistrées (dossier{' '}
            <code>requetes/</code> de l’analyse, ou{' '}
            <code>npm run analyze -- {recordingId} --requests</code>) ; pire cas estimé{' '}
            {formatUsd(run.config?.review?.deepMaxUsd ?? 0)}, plafond restant{' '}
            {formatUsd(run.config?.review?.remainingUsd ?? 0)}.
          </p>
          <ul>
            {requests
              .filter((q) => q.stage === 'deep')
              .map((q) => (
                <li key={q.name}>
                  <a
                    href={`/api/analyses/${run.id}/requests/${q.name}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {q.name}
                  </a>{' '}
                  — {q.sentToClaude ? 'envoyée' : 'pas envoyée'}
                </li>
              ))}
          </ul>
          <label>
            <input
              type="checkbox"
              checked={reviewed}
              onChange={(e) => setReviewed(e.target.checked)}
            />{' '}
            J’ai relu ces requêtes et je confirme le plafond de réservation de{' '}
            {formatUsd(run.budgetUsd)}
          </label>{' '}
          <button type="button" disabled={!reviewed || busy} onClick={() => void approve()}>
            Lancer l’analyse approfondie (Opus)
          </button>
        </section>
      )}

      {run && (
        <>
          <p>
            Analyse{' '}
            {progress
              ? PHASE_LABELS[progress.phase]
              : isAwaitingReview(run)
                ? RUN_STATUS['awaiting_review']
                : (RUN_STATUS[run.status] ?? run.status)}
            {progress?.stopMessage
              ? ` — ${progress.stopMessage}`
              : run.error && run.status !== 'completed'
                ? ` — ${run.error.message}`
                : ''}
            . Coût réel calculé :{' '}
            <strong>{formatUsd(calls?.costs.realCostUsd ?? run.totalCostUsd)}</strong> (plafond de
            réservation {formatUsd(run.budgetUsd)})
            {calls
              ? ` — ${calls.costs.calls} appel(s), ${calls.costs.reusedCalls} réutilisé(s) sans frais`
              : ''}
            .
          </p>
          {(calls?.costs.budgetExceeded ?? run.overrunUsd > 0) && (
            <p className="error" role="alert">
              Dépassement du plafond : le coût réel calculé le dépasse de{' '}
              {formatUsd(calls?.costs.overrunUsd ?? run.overrunUsd)}. L’analyse a été arrêtée.
            </p>
          )}
          {calls && calls.costs.aboveReservationCalls > 0 && !calls.costs.budgetExceeded && (
            <p className="muted">
              {calls.costs.aboveReservationCalls} appel(s) ont coûté plus que leur réservation (+
              {formatUsd(calls.costs.aboveReservationUsd)}), sans dépasser le plafond.
            </p>
          )}
          <p className="muted">
            Coûts calculés à partir des jetons et des tarifs versionnés ; la facture d’Anthropic
            fait foi.
          </p>
          {progress ? (
            <>
              <ProgressStats progress={progress} />
              <ContinuePanel
                progress={progress}
                busy={busy}
                onContinue={(extra, total) => void continueRun(extra, total)}
              />
            </>
          ) : (
            <p className="muted">
              Fenêtres : {windows.length} ({count('analyzed')} analysée(s), {count('refused')}{' '}
              refusée(s), {count('truncated')} tronquée(s), {count('failed')} en échec,{' '}
              {count('skipped')} sautée(s) faute de budget ;{' '}
              {windows.filter((w) => w.origin !== 'signals').length} trouvée(s) par le repérage
              global).
            </p>
          )}
          <p className="muted">
            Pour accepter ou refuser ces propositions : panneau{' '}
            <a href="#revue">« Revue des propositions »</a>.
          </p>
          <ProposalList title={`Clips (${clips.length})`} items={clips} />
          <ProposalList
            title={`Moments secondaires (${secondary.length}) — limites ou peu fiables, à vérifier`}
            items={secondary}
          />
          {run.status === 'completed' && proposals.length === 0 && (
            <p>
              Aucun moment retenu : c’est un résultat normal pour un stream sans moment marquant.
            </p>
          )}
        </>
      )}
    </div>
  );
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Chiffres réels persistés, niveau par niveau (candidats → Haiku → Opus → propositions). */
export function ProgressStats({ progress: p }: { progress: AnalysisProgress }) {
  const c = p.candidates;
  const b = p.budget;
  return (
    <section aria-label="Avancement de l’analyse" className="analysis-progress">
      <h4>Avancement</h4>
      <dl className="analysis-stats">
        <dt>Candidats</dt>
        <dd>
          {c.total === null ? (
            'pas encore construits (repérage non terminé)'
          ) : (
            <>
              <strong>{c.total}</strong> ({c.fromSignals} par les signaux locaux, {c.fromTriage} par
              le repérage, {c.fromBoth} par les deux)
            </>
          )}
        </dd>
        <dt>Présélectionnés pour Opus</dt>
        <dd>
          {c.total === null
            ? '—'
            : `${c.total} : tous les candidats, traités par ordre de priorité (aucune note n’est donnée avant l’analyse par Opus)`}
        </dd>
        <dt>Repérage (Haiku)</dt>
        <dd>
          {p.triage.chunksRead} tranche(s) lue(s)
          {p.triage.chunksFailed > 0 ? `, ${p.triage.chunksFailed} en échec` : ''},{' '}
          {p.triage.momentsFlagged} moment(s) signalé(s) — {formatUsd(p.triage.costUsd)}
        </dd>
        <dt>Approfondis (Opus)</dt>
        <dd>
          <strong>{p.deep.analyzed}</strong> analysé(s)
          {p.deep.refused ? `, ${p.deep.refused} refusé(s)` : ''}
          {p.deep.truncated ? `, ${p.deep.truncated} tronqué(s)` : ''}
          {p.deep.failed ? `, ${p.deep.failed} en échec technique` : ''} —{' '}
          {formatUsd(p.deep.costUsd)}
        </dd>
        <dt>Restants</dt>
        <dd>
          <strong>{c.total === null ? '—' : p.deep.remaining}</strong>
          {p.deep.remaining > 0 && p.deep.avgCostUsd !== null
            ? ` (environ ${formatUsd(round2(p.deep.remaining * p.deep.avgCostUsd))} au coût moyen constaté de ${formatUsd(p.deep.avgCostUsd)} par candidat)`
            : ''}
        </dd>
        <dt>Propositions</dt>
        <dd>
          <strong>{p.proposals.total}</strong> ({p.proposals.clips} clip(s), {p.proposals.secondary}{' '}
          moment(s) secondaire(s))
        </dd>
        <dt>Budget autorisé</dt>
        <dd>
          <strong>{formatUsd(b.authorizedUsd)}</strong>
          {b.grants.length > 0
            ? ` (${formatUsd(b.initialUsd)} au départ${b.grants.map((g) => ` + ${formatUsd(g.amountUsd)}`).join('')})`
            : ''}
        </dd>
        <dt>Budget consommé</dt>
        <dd>
          <strong>{formatUsd(b.spentUsd)}</strong>
          {b.reservedUsd > 0
            ? ` + ${formatUsd(b.reservedUsd)} réservé(s) pour des appels en cours`
            : ''}{' '}
          — reste {formatUsd(b.remainingUsd)}
        </dd>
        {p.stopMessage && (
          <>
            <dt>Raison de l’arrêt</dt>
            <dd>{p.stopMessage}</dd>
          </>
        )}
      </dl>
    </section>
  );
}

/**
 * « Continuer l'analyse » : choix d'un budget supplémentaire puis confirmation explicite du
 * nouveau plafond total, avant tout appel. Rien de déjà obtenu n'est refait.
 */
export function ContinuePanel({
  progress: p,
  busy,
  onContinue,
}: {
  progress: AnalysisProgress;
  busy: boolean;
  onContinue: (extraBudgetUsd: number, acceptBudgetUsd: number) => void;
}) {
  const b = p.budget;
  const needsMore = p.deep.avgCostUsd === null || b.remainingUsd < p.deep.avgCostUsd;
  const [extra, setExtra] = useState(() => (needsMore ? Math.min(3, b.maxExtraUsd) : 0));
  const [confirming, setConfirming] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  if (p.phase === 'running' || p.phase === 'awaiting_review' || p.phase === 'todo') return null;
  if (!p.continuable) {
    const why = p.inputsChanged
      ? 'Les réglages, profils ou transcriptions ont changé depuis cette analyse : elle ne peut pas être poursuivie telle quelle. Ses résultats restent consultables.'
      : p.stopReason === 'overrun'
        ? 'Un dépassement réel du plafond a été constaté : cette analyse ne sera pas poursuivie.'
        : p.deep.remaining === 0 && p.candidates.total !== null
          ? 'Tous les candidats ont été analysés : il ne reste rien de pertinent à analyser, une reprise n’apporterait rien.'
          : null;
    return why ? (
      <p className="muted" role="note">
        {why}
      </p>
    ) : null;
  }

  const total = round2(b.authorizedUsd + extra);
  const valid = Number.isFinite(extra) && extra >= 0 && extra <= b.maxExtraUsd + 1e-9;
  const nothingToSpend = extra === 0 && b.remainingUsd <= 0;
  return (
    <section aria-label="Continuer l’analyse" className="analysis-continue">
      <h4>Continuer l’analyse</h4>
      <p className="muted">
        {p.candidates.total === null
          ? 'Reprend cette même analyse : le repérage est d’abord achevé (tranches déjà lues relues sans frais), puis les candidats sont analysés par'
          : `Reprend cette même analyse sur les ${p.deep.remaining} candidat(s) restant(s), par`}{' '}
        ordre de priorité. Les candidats déjà analysés ne sont jamais renvoyés, les propositions et
        vos décisions sont conservées, et le coût déjà compté ({formatUsd(b.spentUsd)}) n’est jamais
        remis à zéro.
      </p>
      <label>
        Budget supplémentaire ($){' '}
        <input
          type="number"
          min={0}
          max={b.maxExtraUsd}
          step={0.5}
          value={extra}
          disabled={busy || confirming}
          onChange={(e) => setExtra(Number(e.target.value))}
          aria-describedby="continue-budget-help"
        />
      </label>
      <p id="continue-budget-help" className="small muted">
        Au plus {formatUsd(b.maxExtraUsd)} : plafond total limité à {formatUsd(b.maxTotalUsd)} par
        analyse. Reste actuellement {formatUsd(b.remainingUsd)} sur le plafond autorisé.
      </p>
      {!valid && <p className="error">Montant invalide (entre 0 et {formatUsd(b.maxExtraUsd)}).</p>}
      {nothingToSpend && (
        <p className="error">Le plafond est atteint : ajoutez un budget supplémentaire.</p>
      )}
      {!confirming ? (
        <button
          type="button"
          disabled={busy || !valid || nothingToSpend}
          onClick={() => {
            setConfirmed(false);
            setConfirming(true);
          }}
        >
          Continuer l’analyse…
        </button>
      ) : (
        <div role="group" aria-label="Confirmation du budget">
          <p>
            Nouveau plafond total : <strong>{formatUsd(total)}</strong> (
            {formatUsd(b.authorizedUsd)} déjà autorisés
            {extra > 0 ? ` + ${formatUsd(extra)} supplémentaires` : ''}). Aucun appel n’est envoyé
            avant votre confirmation, et aucun ne l’est si son pire cas ne tient pas sous ce
            plafond.
          </p>
          <label>
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
            />{' '}
            Je confirme le plafond total de {formatUsd(total)} pour cette analyse
          </label>{' '}
          <button
            type="button"
            disabled={!confirmed || busy}
            onClick={() => {
              setConfirming(false);
              onContinue(extra, total);
            }}
          >
            Confirmer et continuer
          </button>{' '}
          <button type="button" onClick={() => setConfirming(false)}>
            Annuler
          </button>
        </div>
      )}
    </section>
  );
}

function ProposalList({ title, items }: { title: string; items: Proposal[] }) {
  if (!items.length) return null;
  return (
    <>
      <h4>{title}</h4>
      <ul className="proposals">
        {items.map((p) => (
          <li key={p.id}>
            <strong>{p.title}</strong> — {formatSourceMs(p.srcStartMs)} →{' '}
            {formatSourceMs(p.srcEndMs)} ({Math.round((p.srcEndMs - p.srcStartMs) / 1000)} s) ·{' '}
            {p.categories.join(', ')}
            <br />
            <span>
              Pertinence {p.relevance}/100 · Fiabilité {p.reliability}/100
            </span>
            {(p.reliabilityDetail.reasons ?? []).length > 0 && (
              <span className="muted"> ({(p.reliabilityDetail.reasons ?? []).join(' ; ')})</span>
            )}
            <p>{p.explanation}</p>
            <ul>
              {p.evidence
                .filter((e) => e.kind === 'quote')
                .map((e, i) => (
                  <li key={i}>
                    ✓ #{e.segmentId} « {e.quote} »
                  </li>
                ))}
            </ul>
            {p.flags.length > 0 && <p className="muted">Alertes : {p.flags.join(', ')}</p>}
            {p.uncertainty && <p className="muted">Incertain : {p.uncertainty}</p>}
          </li>
        ))}
      </ul>
    </>
  );
}
