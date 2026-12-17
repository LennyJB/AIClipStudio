/**
 * Analyse visuelle d'une référence par Claude (PR D) — PAYANTE, jamais automatique :
 *  1. « Estimer » (local, gratuit) : les images EXACTES qui partiraient, le coût estimé et le
 *     coût maximal garanti ;
 *  2. accord explicite : case à cocher (envoi des images à Claude, Anthropic) et plafond accepté
 *     (au moins le coût maximal, au plus le plafond configuré) ;
 *  3. résultat : valeurs mesurées (sous-titres, cadrage, facecam), coût réel, historique.
 * Rien ne part sans le clic final sur « Lancer l’analyse payante ».
 */
import { useCallback, useEffect, useState } from 'react';
import { Button, Callout } from '../ui/components';
import { styleApi, type FeatureDef, type VisionEstimate, type VisionRun } from './api';
import { formatValue } from './summary';

/** Dollars : 2 à 3 décimales (4 sous le centime), pour qu'une petite dépense reste lisible. */
const usd = (v: number) =>
  `${v < 0.01 ? v.toFixed(4) : v < 1 ? v.toFixed(3).replace(/0$/u, '') : v.toFixed(2)} $`;
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function VisionPanel({
  referenceId,
  disabled,
  catalog,
}: {
  referenceId: string;
  disabled: boolean;
  catalog: { features: FeatureDef[] } | null;
}) {
  const [estimate, setEstimate] = useState<VisionEstimate | null>(null);
  const [consent, setConsent] = useState(false);
  const [accept, setAccept] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runs, setRuns] = useState<VisionRun[]>([]);
  const [spent, setSpent] = useState(0);

  const refresh = useCallback(async () => {
    const r = await styleApi.visionRuns(referenceId);
    setRuns(r.runs);
    setSpent(r.totalSpentUsd);
    return r.runs;
  }, [referenceId]);

  useEffect(() => {
    let alive = true;
    void styleApi
      .visionRuns(referenceId)
      .then((r) => {
        if (!alive) return;
        setRuns(r.runs);
        setSpent(r.totalSpentUsd);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [referenceId]);

  // Suivi d'une analyse en cours.
  const pending = runs.some((r) => r.status === 'queued' || r.status === 'running');
  useEffect(() => {
    if (!pending) return;
    const h = setInterval(() => void refresh().catch(() => {}), 1500);
    return () => clearInterval(h);
  }, [pending, refresh]);

  const doEstimate = async () => {
    setBusy(true);
    setError(null);
    setConsent(false);
    try {
      const e = await styleApi.visionEstimate(referenceId);
      setEstimate(e);
      setAccept(e.maxUsd.toFixed(2) === '0.00' ? String(e.maxUsd) : e.maxUsd.toFixed(2));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const acceptValue = Number(accept.replace(',', '.'));
  const acceptOk =
    !!estimate &&
    Number.isFinite(acceptValue) &&
    acceptValue + 1e-9 >= estimate.maxUsd &&
    acceptValue <= estimate.limitUsd + 1e-9;

  const doRun = async () => {
    if (!estimate || !consent || !acceptOk) return;
    setBusy(true);
    setError(null);
    try {
      await styleApi.visionRun(referenceId, estimate.estimateId, acceptValue);
      setEstimate(null);
      setConsent(false);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const defs = new Map((catalog?.features ?? []).map((f) => [f.key, f]));
  const latest = runs[0];

  return (
    <details className="ref-vision" data-testid="vision-panel">
      <summary>Analyse visuelle (Claude, payante)</summary>
      <p className="small muted">
        Mesure les sous-titres (présence, position, taille, couleurs, majuscules, lignes), la
        disposition et la facecam sur quelques images de cette vidéo. Les images sont envoyées à
        Claude (Anthropic) <strong>seulement si vous l’acceptez</strong>, après avoir vu les images
        et le coût. Le texte des sous-titres n’est jamais transcrit.
      </p>
      {!estimate && (
        <Button
          size="sm"
          disabled={disabled || busy || pending}
          onClick={() => void doEstimate()}
          data-testid="vision-estimate"
        >
          Estimer le coût (gratuit, local)
        </Button>
      )}
      {error && (
        <p className="error small" role="alert" data-testid="vision-error">
          {error}
        </p>
      )}
      {estimate && (
        <div className="ref-vision-estimate" data-testid="vision-estimate-box">
          <p className="small">
            {estimate.frames.length} images envoyées à <code>{estimate.model}</code> :
          </p>
          <div className="ref-vision-frames">
            {estimate.frames.map((f) => (
              <figure key={f.label}>
                <img
                  src={styleApi.visionFrameUrl(estimate.estimateId, f.label)}
                  alt={`Image ${f.label} à ${(f.atMs / 1000).toFixed(1)} s`}
                  loading="lazy"
                />
                <figcaption className="small muted">
                  {f.label} · {(f.atMs / 1000).toFixed(1)} s
                </figcaption>
              </figure>
            ))}
          </div>
          <dl className="ref-vision-cost">
            <div>
              <dt>Coût estimé</dt>
              <dd data-testid="vision-cost-estimate">≈ {usd(estimate.estimateUsd)}</dd>
            </div>
            <div>
              <dt>Coût maximal garanti</dt>
              <dd data-testid="vision-cost-max">{usd(estimate.maxUsd)}</dd>
            </div>
            <div>
              <dt>Plafond configuré</dt>
              <dd>{usd(estimate.limitUsd)}</dd>
            </div>
          </dl>
          <p className="small muted">
            ≈ {estimate.inputTokens.toLocaleString('fr-FR')} jetons d’entrée, au plus{' '}
            {estimate.maxOutputTokens.toLocaleString('fr-FR')} en sortie (tarifs du{' '}
            {estimate.pricingVersion}). Une seule requête, aucune nouvelle tentative automatique.
          </p>
          {!estimate.claudeConfigured ? (
            <Callout tone="warn">
              Claude API n’est pas configurée (ANTHROPIC_API_KEY absente) : l’analyse ne peut pas
              être lancée.
            </Callout>
          ) : (
            <>
              <label className="insp-field">
                Plafond accepté ($){' '}
                <input
                  type="text"
                  inputMode="decimal"
                  value={accept}
                  onChange={(e) => setAccept(e.target.value)}
                  data-testid="vision-accept"
                  aria-invalid={!acceptOk}
                />
              </label>
              {!acceptOk && (
                <p className="warning small">
                  Entre {usd(estimate.maxUsd)} (coût maximal) et {usd(estimate.limitUsd)} (plafond
                  configuré).
                </p>
              )}
              <label className="insp-field">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(e) => setConsent(e.target.checked)}
                  data-testid="vision-consent"
                />{' '}
                J’accepte l’envoi de ces {estimate.frames.length} images à Claude (Anthropic) et une
                dépense d’au plus {acceptOk ? usd(acceptValue) : '…'}.
              </label>
              <p className="insp-actions">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!consent || !acceptOk || busy}
                  onClick={() => void doRun()}
                  data-testid="vision-run"
                >
                  Lancer l’analyse payante
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setEstimate(null);
                    setConsent(false);
                  }}
                >
                  Annuler
                </Button>
              </p>
            </>
          )}
        </div>
      )}
      {pending && (
        <p className="small" data-testid="vision-pending">
          Analyse en cours…
        </p>
      )}
      {latest && latest.status === 'succeeded' && latest.values && (
        <div data-testid="vision-result">
          <p className="small">
            Dernière analyse : {usd(latest.costUsd ?? 0)} (plafond {usd(latest.acceptedMaxUsd)}).
            Ces valeurs sont proposées dans le brouillon du profil au prochain apprentissage.
          </p>
          <dl className="ref-vision-values">
            {Object.entries(latest.values).map(([k, v]) => (
              <div key={k}>
                <dt>{defs.get(k)?.label ?? k}</dt>
                <dd>{formatValue(defs.get(k), v)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {latest && latest.status === 'failed' && (
        <p className="error small" data-testid="vision-failed">
          Dernière analyse en échec : {latest.error?.message ?? 'erreur inconnue'}
          {latest.costUsd !== null ? ` (dépense : ${usd(latest.costUsd)})` : ' (aucune dépense)'}
        </p>
      )}
      {runs.length > 0 && (
        <p className="small muted" data-testid="vision-spent">
          {runs.length} analyse(s) visuelle(s) pour cette référence · total dépensé (toutes
          références) : {usd(spent)}
        </p>
      )}
    </details>
  );
}
