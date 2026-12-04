import { describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS, openDatabase } from './db';

const addJob = (db: ReturnType<typeof openDatabase>, id: string) =>
  db
    .prepare(
      `INSERT INTO jobs (id, type, lane, target_key, status, progress)
       VALUES (?, 'transcribe_recording', 'heavy', ?, 'running', 0.4)`,
    )
    .run(id, `cible-${id}`);

describe('migration 13 : progression détaillée des traitements', () => {
  it('appliquée sur une base v12 : traitements existants conservés, détail nul', () => {
    expect(MIGRATIONS[12]).toMatchObject({ version: 13, name: 'job_progress_detail' });
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 12));
    addJob(db, 'ancien');
    expect(migrate(db, MIGRATIONS.slice(0, 13))).toEqual([13]);
    expect(
      db.prepare(`SELECT status, progress, progress_detail_json AS d FROM jobs`).get(),
    ).toEqual({ status: 'running', progress: 0.4, d: null });
  });

  it('n’accepte qu’un JSON valide', () => {
    const db = openDatabase(':memory:');
    addJob(db, 'j1');
    const set = db.prepare(`UPDATE jobs SET progress_detail_json = ? WHERE id = 'j1'`);
    expect(() => set.run('pas du json')).toThrow(/CHECK/u);
    set.run('{"kind":"transcription"}');
    set.run(null);
  });

  it('idempotente : colonne déjà présente (base de développement) → aucune erreur, rien de recréé', () => {
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 12));
    db.exec(`ALTER TABLE jobs ADD COLUMN progress_detail_json TEXT
      CHECK (progress_detail_json IS NULL OR json_valid(progress_detail_json))`);
    addJob(db, 'j1');
    db.prepare(`UPDATE jobs SET progress_detail_json = '{"a":1}' WHERE id = 'j1'`).run();
    expect(migrate(db, MIGRATIONS.slice(0, 13))).toEqual([13]);
    expect(db.prepare(`SELECT progress_detail_json AS d FROM jobs`).get()).toEqual({
      d: '{"a":1}',
    });
  });
});
