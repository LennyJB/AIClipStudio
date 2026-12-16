import { describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS, openDatabase, type Db } from './db';
import { analysisPhase } from './analysis/progress';
import { AnalysisRepository } from './analysis/repository';

const seedRecording = (db: Db) =>
  db
    .prepare(
      `INSERT INTO recordings (id, source_path, file_name, size_bytes, mtime_ms, fingerprint, container,
         duration_sec, duration_source, game_id, media_info_json) VALUES
       ('rec', '/videos/a.mkv', 'a.mkv', 10, 1, 'fp', 'mkv', 60, 'format', 'generic', '{}')`,
    )
    .run();

const seedRun = (db: Db, id: string, status: string, stage: string | null) =>
  db
    .prepare(
      `INSERT INTO analysis_runs (id, recording_id, mode, status, stage, pipeline_version,
         pricing_version, input_key, transcription_ids_json, config_json, privacy_json,
         profiles_json, budget_usd, spent_usd)
       VALUES (?, 'rec', 'claude', ?, ?, 1, 'p1', ?, '[]', '{}', '{}', '{}', 5, 1)`,
    )
    .run(id, status, stage, `k-${id}`);

const seedWindow = (db: Db, runId: string) =>
  db
    .prepare(
      `INSERT INTO analysis_windows (id, run_id, rank, origin, far_start_ms, src_start_ms,
         core_start_ms, core_end_ms, src_end_ms, local_score, signals_json, status, cache_key)
       VALUES (?, ?, 1, 'signals', 0, 0, 1000, 2000, 3000, 0.5, '[]', 'skipped', 'c')`,
    )
    .run(`w-${runId}`, runId);

const builtAt = (db: Db, id: string) =>
  (
    db.prepare('SELECT windows_built_at AS v FROM analysis_runs WHERE id = ?').get(id) as {
      v: string | null;
    }
  ).v;

describe('migration 18 : construction des fenêtres persistée (zéro fenêtre ≠ pas construites)', () => {
  it('appliquée sur une base v17 : analyses existantes classées sans ambiguïté', () => {
    expect(MIGRATIONS[17]).toMatchObject({ version: 18, name: 'analysis_windows_built' });
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 17));
    seedRecording(db);
    seedRun(db, 'completed-zero', 'completed', 'done'); // terminée sans aucun candidat
    seedRun(db, 'budget-triage', 'budget_exhausted', 'done'); // plafond pendant le repérage
    seedRun(db, 'budget-windows', 'budget_exhausted', 'done');
    seedWindow(db, 'budget-windows');
    seedRun(db, 'interrupted-triage', 'interrupted', 'triage');
    seedRun(db, 'interrupted-deep', 'interrupted', 'deep');
    expect(migrate(db, MIGRATIONS.slice(0, 18))).toEqual([18]);

    expect(builtAt(db, 'completed-zero')).not.toBeNull();
    expect(builtAt(db, 'budget-triage')).toBeNull();
    expect(builtAt(db, 'budget-windows')).not.toBeNull();
    expect(builtAt(db, 'interrupted-triage')).toBeNull();
    expect(builtAt(db, 'interrupted-deep')).not.toBeNull();

    const repo = new AnalysisRepository(db);
    const phase = (id: string) =>
      analysisPhase({ run: repo.getRun(id)!, windows: repo.windowCounts(id) });
    // Terminée avec zéro candidat : terminée, plus jamais « partielle (fenêtres en échec) ».
    expect(phase('completed-zero')).toMatchObject({ phase: 'done', continuable: false });
    // Arrêtées avant la construction : partielles et reprenables, comme avant.
    expect(phase('budget-triage')).toMatchObject({
      phase: 'partial',
      stopReason: 'budget',
      windowsBuilt: false,
      continuable: true,
    });
    expect(phase('interrupted-triage')).toMatchObject({
      phase: 'partial',
      stopReason: 'interrupted',
      windowsBuilt: false,
      continuable: true,
    });
  });

  it('posé par l’insertion des fenêtres, même vide, et jamais effacé ni modifié', () => {
    const db = openDatabase(':memory:');
    seedRecording(db);
    seedRun(db, 'run', 'running', 'windows');
    const repo = new AnalysisRepository(db);
    expect(repo.getRun('run')!.windowsBuiltAt).toBeNull();
    repo.insertWindows('run', []);
    const first = repo.getRun('run')!.windowsBuiltAt;
    expect(first).not.toBeNull();
    expect(repo.getRun('run')!.windowCount).toBe(0);
    // Une nouvelle insertion ne déplace pas la date d'origine.
    repo.insertWindows('run', []);
    expect(repo.getRun('run')!.windowsBuiltAt).toBe(first);
    for (const sql of [
      `UPDATE analysis_runs SET windows_built_at = NULL`,
      `UPDATE analysis_runs SET windows_built_at = '2000-01-01'`,
    ]) {
      expect(() => db.prepare(sql).run(), sql).toThrow(/ne s’efface pas/);
    }
  });
});
