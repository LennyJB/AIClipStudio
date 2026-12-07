import { describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS, openDatabase } from './db';

const insertRef = (db: ReturnType<typeof openDatabase>) =>
  db
    .prepare(
      `INSERT INTO style_references (id, kind, label, source_path, file_name, fingerprint)
       VALUES ('r1', 'edited', 'a.mp4', '/v/a.mp4', 'a.mp4', 'fp')`,
    )
    .run();

describe('migration 15 : durée et dimensions des références vidéo', () => {
  it('appliquée sur une base v14 : références existantes conservées, valeurs inconnues (NULL)', () => {
    expect(MIGRATIONS[14]).toMatchObject({ version: 15, name: 'style_reference_media' });
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 14));
    insertRef(db);
    expect(migrate(db, MIGRATIONS.slice(0, 15))).toEqual([15]);
    expect(
      db.prepare('SELECT label, status, duration_ms, width, height FROM style_references').get(),
    ).toEqual({ label: 'a.mp4', status: 'pending', duration_ms: null, width: null, height: null });
  });

  it('valeurs contrôlées ; fichiers d’une référence toujours immuables', () => {
    const db = openDatabase(':memory:');
    insertRef(db);
    db.prepare(
      'UPDATE style_references SET duration_ms = 12000, width = 1080, height = 1920',
    ).run();
    expect(() => db.prepare('UPDATE style_references SET duration_ms = -1').run()).toThrow(
      /CHECK/u,
    );
    expect(() => db.prepare('UPDATE style_references SET width = 0').run()).toThrow(/CHECK/u);
    expect(() =>
      db.prepare(`UPDATE style_references SET source_path = '/autre.mp4'`).run(),
    ).toThrow(/immuables/u);
  });
});
