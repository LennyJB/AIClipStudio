/**
 * État d'avancement d'une analyse avec Claude, calculé côté serveur à partir des données
 * PERSISTÉES (statut de l'analyse, statut de chaque fenêtre, appels, propositions).
 *
 * Niveaux d'analyse, distincts :
 *  - candidats : fenêtres construites (signaux locaux ∪ moments signalés par le repérage) ;
 *  - repérage (Haiku) : lecture de la transcription par tranches, moments signalés ;
 *  - analyse approfondie (Opus) : une fenêtre est « approfondie » quand Opus a rendu un résultat
 *    exploitable et enregistré (`analyzed`). Un refus ou une sortie tronquée est un résultat
 *    définitif (le renvoyer coûterait encore pour le même résultat).
 *
 * Restent à analyser : `pending`, `prepared`, `skipped` (plafond atteint) et `failed` (échec
 * technique, retenté lors d'une reprise). Un appel seulement démarré ne compte jamais comme fait.
 */
import { AWAITING_REVIEW, SUPERSEDED, type AnalysisRunDto, type WindowCounts } from './repository';

export type AnalysisPhase =
  | 'todo' //            aucune analyse commencée
  | 'running' //         analyse en file ou en cours
  | 'awaiting_review' // repérage fait, requêtes Opus écrites, en attente de l'accord du créateur
  | 'partial' //         commencée, candidats restants (plafond atteint, interruption…)
  | 'done' //            tous les candidats ont atteint le niveau prévu
  | 'stopped' //         arrêt volontaire du créateur
  | 'error'; //          échec technique nécessitant une intervention

export type StopReason =
  | 'budget' //       plafond de réservation atteint
  | 'overrun' //      coût réel au-delà du plafond : aucune poursuite possible sur cette analyse
  | 'interrupted' //  arrêt du serveur ou de l'application
  | 'cancelled' //    arrêt demandé par le créateur
  | 'failed_windows' // terminée, mais des fenêtres ont échoué techniquement
  | 'error'; //       échec technique de l'analyse

export const REMAINING_STATUSES = ['pending', 'prepared', 'skipped', 'failed'] as const;

export interface PhaseInput {
  run: Pick<
    AnalysisRunDto,
    'mode' | 'status' | 'stage' | 'error' | 'overrunUsd' | 'config' | 'windowsBuiltAt'
  >;
  windows: WindowCounts;
}

export interface PhaseResult {
  phase: AnalysisPhase;
  stopReason: StopReason | null;
  /** Fenêtres restant à analyser par Opus. */
  remaining: number;
  /**
   * Fenêtres construites, d'après l'indicateur persistant `windows_built_at` (migration 18) et
   * non d'après leur nombre : une analyse peut construire ZÉRO fenêtre (aucun candidat).
   */
  windowsBuilt: boolean;
  /** Une reprise sur CETTE analyse a du sens (travail restant, aucun dépassement réel). */
  continuable: boolean;
}

export function remainingOf(w: WindowCounts): number {
  return REMAINING_STATUSES.reduce((n, s) => n + (w.byStatus[s] ?? 0), 0);
}

export function analysisPhase({ run, windows }: PhaseInput): PhaseResult {
  const remaining = remainingOf(windows);
  const windowsBuilt = run.windowsBuiltAt !== null;
  // Travail restant : des candidats à analyser, ou le repérage / la construction à terminer.
  const leftover = remaining > 0 || !windowsBuilt;
  // Arrêtée avant sa fin normale : la reprendre termine la consolidation, même sans candidat
  // restant (aucun appel payant dans ce cas).
  const unfinished = ['interrupted', 'cancelled', 'failed'].includes(run.status);
  const result = (phase: AnalysisPhase, stopReason: StopReason | null): PhaseResult => ({
    phase,
    stopReason,
    remaining,
    windowsBuilt,
    continuable:
      ['partial', 'stopped', 'error'].includes(phase) &&
      (leftover || unfinished) &&
      run.overrunUsd <= 0 &&
      stopReason !== 'overrun' &&
      run.error?.code !== SUPERSEDED,
  });

  switch (run.status) {
    case 'running':
      return result('running', null);
    case 'pending':
      return run.stage === AWAITING_REVIEW &&
        !(run.config as { reviewApprovedAt?: string }).reviewApprovedAt
        ? result('awaiting_review', null)
        : result('running', null);
    case 'completed':
      return leftover ? result('partial', 'failed_windows') : result('done', null);
    case 'budget_exhausted':
      if (run.overrunUsd > 0 || run.error?.code === 'BUDGET_OVERRUN') {
        return result('partial', 'overrun');
      }
      return leftover ? result('partial', 'budget') : result('done', null);
    case 'interrupted':
      return result('partial', 'interrupted');
    case 'cancelled':
      return result('stopped', 'cancelled');
    case 'failed':
      return result('error', 'error');
  }
}

/** Libellé de la raison d'arrêt (affichage). */
export const STOP_REASON_LABELS: Record<StopReason, string> = {
  budget: 'Plafond de budget atteint : résultats conservés, candidats restants',
  overrun:
    'Coût réel au-delà du plafond (dépassement constaté) : cette analyse ne peut plus être poursuivie',
  interrupted: 'Interrompue (arrêt du serveur ou de l’application) : résultats conservés',
  cancelled: 'Arrêtée à votre demande : résultats conservés',
  failed_windows: 'Certaines fenêtres ont échoué techniquement : elles peuvent être retentées',
  error: 'Échec technique',
};
