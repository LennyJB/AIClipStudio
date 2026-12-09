import { describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS, openDatabase, type Db } from './db';
import { analysisPhase } from './analysis/progress';
import { AnalysisRepository } from './analysis/repository';

const seed = (db: Db, status = 'budget_exhausted') => {
  db.prepare(
    `INSERT INTO recordings (id, source_path, file_name, size_bytes, mtime_ms, fingerprint, container,
       duration_sec, duration_source, game_id, media_info_json) VALUES
     ('rec', '/videos/a.mkv', 'a.mkv', 10, 1, 'fp', 'mkv', 60, 'format', 'generic', '{}')`,
  ).run();
  db.prepare(
    `INSERT INTO analysis_runs (id, recording_id, mode, status, pipeline_version, pricing_version,
       input_key, transcription_ids_json, config_json, privacy_json, profiles_json, budget_usd,
       spent_usd, error_code, error_message)
     VALUES ('run', 'rec', 'claude', ?, 1, 'p1', 'k', '[]', '{}', '{}', '{}', 5, 4.97,
       'BUDGET_EXHAUSTED', 'Plafond atteint')`,
  ).run(status);
};

describe('migration 17 : accords de budget, coûts jamais remis à zéro', () => {
  it('appliquée sur une base v16 : analyse arrêtée au plafond conservée, lisible et partielle', () => {
    expect(MIGRATIONS[16]).toMatchObject({ version: 17, name: 'analysis_budget_grants' });
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 16));
    seed(db);
    expect(migrate(db, MIGRATIONS.slice(0, 17))).toEqual([17]);
    // Le dépôt lit le schéma courant : on applique les migrations suivantes.
    migrate(db, MIGRATIONS);
    const repo = new AnalysisRepository(db);
    const run = repo.getRun('run')!;
    expect(run).toMatchObject({ status: 'budget_exhausted', budgetUsd: 5, spentUsd: 4.97 });
    expect(repo.listGrants('run')).toEqual([]);
    // Ancienne analyse arrêtée par le plafond : « partiellement analysée », jamais une erreur.
    expect(analysisPhase({ run, windows: repo.windowCounts('run') })).toMatchObject({
      phase: 'partial',
      stopReason: 'budget',
      continuable: true,
    });
  });

  it('budget et coûts jamais abaissés ; accords immuables et cohérents', () => {
    const db = openDatabase(':memory:');
    seed(db);
    for (const sql of [
      `UPDATE analysis_runs SET budget_usd = 4`,
      `UPDATE analysis_runs SET spent_usd = 0`,
      `UPDATE analysis_runs SET overrun_usd = overrun_usd - 0.1`,
    ]) {
      expect(() => db.prepare(sql).run(), sql).toThrow(
        /ne peut pas baisser|jamais remis à zéro|CHECK/u,
      );
    }
    db.prepare(`UPDATE analysis_runs SET budget_usd = 8`).run(); // hausse : permise
    db.prepare(
      `INSERT INTO analysis_budget_grants (id, run_id, amount_usd, budget_before_usd,
         budget_after_usd, spent_at_grant_usd) VALUES ('g', 'run', 3, 5, 8, 4.97)`,
    ).run();
    expect(() => db.prepare(`UPDATE analysis_budget_grants SET amount_usd = 1`).run()).toThrow(
      /immuable/u,
    );
    // Incohérent (5 + 3 ≠ 9) ou nul : refusé.
    expect(() =>
      db
        .prepare(
          `INSERT INTO analysis_budget_grants (id, run_id, amount_usd, budget_before_usd,
             budget_after_usd, spent_at_grant_usd) VALUES ('h', 'run', 3, 5, 9, 4.97)`,
        )
        .run(),
    ).toThrow(/CHECK/u);
    expect(() =>
      db
        .prepare(
          `INSERT INTO analysis_budget_grants (id, run_id, amount_usd, budget_before_usd,
             budget_after_usd, spent_at_grant_usd) VALUES ('i', 'run', 0, 5, 5, 4.97)`,
        )
        .run(),
    ).toThrow(/CHECK/u);
  });

  it('reprise : budget relevé et accord enregistré dans la même transaction, une seule fois', () => {
    const db = openDatabase(':memory:');
    seed(db);
    const repo = new AnalysisRepository(db);
    expect(repo.reopenForContinue('run', { id: 'g1', amountUsd: 3 }, 5)).toBe(true);
    expect(repo.getRun('run')).toMatchObject({ status: 'pending', budgetUsd: 8, spentUsd: 4.97 });
    // Deuxième demande fondée sur l'ancien plafond : refusée, rien n'est appliqué deux fois.
    expect(repo.reopenForContinue('run', { id: 'g2', amountUsd: 3 }, 5)).toBe(false);
    expect(repo.getRun('run')!.budgetUsd).toBe(8);
    expect(repo.listGrants('run')).toEqual([
      expect.objectContaining({
        amountUsd: 3,
        budgetBeforeUsd: 5,
        budgetAfterUsd: 8,
        spentAtGrantUsd: 4.97,
      }),
    ]);
  });
});
