import { describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS, openDatabase } from './db';

const addJob = (db: ReturnType<typeof openDatabase>, id: string) =>
  db
    .prepare(
      `INSERT INTO jobs (id, type, lane, target_key, status, progress)
       VALUES (?, 'transcribe_recording', 'heavy', ?, 'running', 0.4)`,
    )
    .run(id, `cible-${id}`);

describe('migration 12 : progression détaillée des traitements', () => {
  it('appliquée sur une base v11 : traitements existants conservés, détail nul', () => {
    expect(MIGRATIONS[11]).toMatchObject({ version: 12, name: 'job_progress_detail' });
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 11));
    addJob(db, 'ancien');
    expect(migrate(db, MIGRATIONS.slice(0, 12))).toEqual([12]);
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
});
