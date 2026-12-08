import { describe, expect, it } from 'vitest';
import { analysisPhase, remainingOf, type PhaseInput } from './progress';
import { AWAITING_REVIEW, SUPERSEDED, type WindowCounts } from './repository';

const counts = (byStatus: Record<string, number>): WindowCounts => ({
  total: Object.values(byStatus).reduce((a, b) => a + b, 0),
  byStatus,
  byOrigin: { signals: 0, triage: 0, both: 0 },
});
const input = (
  run: Partial<PhaseInput['run']>,
  byStatus: Record<string, number> = {},
): PhaseInput => ({
  run: {
    mode: 'claude',
    status: 'completed',
    stage: null,
    error: null,
    overrunUsd: 0,
    config: {},
    windowsBuiltAt: '2026-01-01 00:00:00',
    ...run,
  } as PhaseInput['run'],
  windows: counts(byStatus),
});

describe('état d’une analyse (calculé sur les données persistées)', () => {
  it('restants = en attente, préparés, sautés (plafond) et en échec technique ; jamais ceux déjà traités', () => {
    expect(
      remainingOf(
        counts({
          pending: 1,
          prepared: 2,
          skipped: 3,
          failed: 4,
          analyzed: 5,
          refused: 6,
          truncated: 7,
        }),
      ),
    ).toBe(10);
  });

  it('plafond atteint avec des candidats restants : partielle (pas une erreur), reprise possible', () => {
    expect(
      analysisPhase(input({ status: 'budget_exhausted' }, { analyzed: 30, skipped: 200 })),
    ).toEqual({
      phase: 'partial',
      stopReason: 'budget',
      remaining: 200,
      windowsBuilt: true,
      continuable: true,
    });
  });

  it('plafond atteint mais plus rien à analyser : terminée, aucune reprise inutile', () => {
    expect(
      analysisPhase(input({ status: 'budget_exhausted' }, { analyzed: 3, refused: 1 })),
    ).toMatchObject({
      phase: 'done',
      continuable: false,
    });
  });

  it('plafond atteint pendant le repérage (fenêtres pas encore construites) : partielle, reprise possible', () => {
    expect(
      analysisPhase(input({ status: 'budget_exhausted', windowsBuiltAt: null })),
    ).toMatchObject({
      phase: 'partial',
      stopReason: 'budget',
      windowsBuilt: false,
      continuable: true,
    });
  });

  it('dépassement réel : partielle, jamais poursuivie', () => {
    expect(
      analysisPhase(input({ status: 'budget_exhausted', overrunUsd: 0.2 }, { skipped: 5 })),
    ).toMatchObject({ phase: 'partial', stopReason: 'overrun', continuable: false });
    expect(
      analysisPhase(
        input(
          { status: 'budget_exhausted', error: { code: 'BUDGET_OVERRUN', message: '' } },
          { skipped: 5 },
        ),
      ),
    ).toMatchObject({ stopReason: 'overrun', continuable: false });
  });

  it('interrompue, annulée, en échec : partielle, arrêtée, erreur — toutes reprenables s’il reste du travail', () => {
    expect(analysisPhase(input({ status: 'interrupted' }, { pending: 2 }))).toMatchObject({
      phase: 'partial',
      stopReason: 'interrupted',
      continuable: true,
    });
    expect(analysisPhase(input({ status: 'cancelled' }, { pending: 2 }))).toMatchObject({
      phase: 'stopped',
      stopReason: 'cancelled',
      continuable: true,
    });
    expect(analysisPhase(input({ status: 'failed' }, { failed: 1 }))).toMatchObject({
      phase: 'error',
      continuable: true,
    });
  });

  it('remplacée par une autre analyse : jamais reprise', () => {
    expect(
      analysisPhase(
        input({ status: 'cancelled', error: { code: SUPERSEDED, message: '' } }, { pending: 2 }),
      ),
    ).toMatchObject({ phase: 'stopped', continuable: false });
  });

  it('en cours ou en pause de relecture : ni partielle, ni reprenable', () => {
    expect(analysisPhase(input({ status: 'running' }, { pending: 2 }))).toMatchObject({
      phase: 'running',
      continuable: false,
    });
    expect(
      analysisPhase(input({ status: 'pending', stage: AWAITING_REVIEW }, { prepared: 2 })),
    ).toMatchObject({ phase: 'awaiting_review', continuable: false });
    expect(
      analysisPhase(
        input(
          { status: 'pending', stage: AWAITING_REVIEW, config: { reviewApprovedAt: 'x' } },
          { prepared: 2 },
        ),
      ),
    ).toMatchObject({ phase: 'running' });
  });

  it('terminée avec des fenêtres en échec technique : partielle, ces fenêtres peuvent être retentées', () => {
    expect(analysisPhase(input({ status: 'completed' }, { analyzed: 4, failed: 1 }))).toMatchObject(
      {
        phase: 'partial',
        stopReason: 'failed_windows',
        remaining: 1,
        continuable: true,
      },
    );
    expect(analysisPhase(input({ status: 'completed' }, { analyzed: 4 }))).toMatchObject({
      phase: 'done',
      continuable: false,
    });
  });

  it('terminée avec zéro candidat (fenêtres construites, aucune trouvée) : terminée, pas partielle', () => {
    expect(analysisPhase(input({ status: 'completed' }))).toEqual({
      phase: 'done',
      stopReason: null,
      remaining: 0,
      windowsBuilt: true,
      continuable: false,
    });
    // Idem si le plafond a été touché juste après une construction vide : rien à reprendre.
    expect(analysisPhase(input({ status: 'budget_exhausted' }))).toMatchObject({
      phase: 'done',
      continuable: false,
    });
  });

  it('zéro fenêtre ne suffit pas à conclure : seul l’indicateur persistant fait foi', () => {
    // Mêmes compteurs (0 fenêtre), indicateur différent → états différents.
    expect(analysisPhase(input({ status: 'completed', windowsBuiltAt: null }))).toMatchObject({
      phase: 'partial',
      stopReason: 'failed_windows',
      windowsBuilt: false,
      continuable: true,
    });
    expect(analysisPhase(input({ status: 'completed' }))).toMatchObject({ phase: 'done' });
  });

  it('interrompue avant la construction des fenêtres : partielle et reprenable', () => {
    expect(analysisPhase(input({ status: 'interrupted', windowsBuiltAt: null }))).toEqual({
      phase: 'partial',
      stopReason: 'interrupted',
      remaining: 0,
      windowsBuilt: false,
      continuable: true,
    });
    expect(analysisPhase(input({ status: 'cancelled', windowsBuiltAt: null }))).toMatchObject({
      phase: 'stopped',
      windowsBuilt: false,
      continuable: true,
    });
  });

  it('interrompue après une construction vide : reprenable pour terminer la consolidation', () => {
    expect(analysisPhase(input({ status: 'interrupted' }))).toMatchObject({
      phase: 'partial',
      stopReason: 'interrupted',
      remaining: 0,
      windowsBuilt: true,
      continuable: true,
    });
  });
});
