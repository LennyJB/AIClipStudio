import { describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS, openDatabase } from './db';

const insertRef = (db: ReturnType<typeof openDatabase>) =>
  db
    .prepare(
      `INSERT INTO style_references (id, kind, label, source_path, file_name, fingerprint)
       VALUES ('r1', 'edited', 'a.mp4', '/v/a.mp4', 'a.mp4', 'fp')`,
    )
    .run();

describe('migration 15 : durée et dimensions des références, profils par jeu', () => {
  it('appliquée sur une base v14 : références existantes conservées, valeurs inconnues (NULL)', () => {
    expect(MIGRATIONS[14]).toMatchObject({
      version: 15,
      name: 'style_reference_media_game_profiles',
    });
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 14));
    insertRef(db);
    expect(migrate(db, MIGRATIONS.slice(0, 15))).toEqual([15]);
    expect(
      db.prepare('SELECT label, status, duration_ms, width, height FROM style_references').get(),
    ).toEqual({ label: 'a.mp4', status: 'pending', duration_ms: null, width: null, height: null });
  });

  it('profils existants restés généraux ; Valorant, Fortnite, Minecraft fournis, vides, non validés', () => {
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 14));
    db.prepare(
      `INSERT INTO style_profiles (id, name, content_types_json) VALUES ('perso', 'Perso', '["gaming"]')`,
    ).run();
    migrate(db, MIGRATIONS.slice(0, 15));
    const rows = db
      .prepare(
        'SELECT id, game_id, builtin, content_types_json AS t FROM style_profiles ORDER BY rowid',
      )
      .all();
    expect(rows).toEqual([
      { id: 'gaming', game_id: null, builtin: 1, t: '["gaming"]' },
      { id: 'just_chatting', game_id: null, builtin: 1, t: '["just_chatting"]' },
      { id: 'reaction', game_id: null, builtin: 1, t: '["reaction"]' },
      { id: 'podcast', game_id: null, builtin: 1, t: '["podcast"]' },
      { id: 'irl', game_id: null, builtin: 1, t: '["irl"]' },
      { id: 'mixed', game_id: null, builtin: 1, t: '["mixed"]' },
      { id: 'perso', game_id: null, builtin: 0, t: '["gaming"]' },
      { id: 'valorant', game_id: 'valorant', builtin: 1, t: '["gaming"]' },
      { id: 'fortnite', game_id: 'fortnite', builtin: 1, t: '["gaming"]' },
      { id: 'minecraft', game_id: 'minecraft', builtin: 1, t: '["gaming"]' },
    ]);
    expect(db.prepare('SELECT count(*) AS n FROM style_profile_versions').get()).toEqual({ n: 0 });
    expect(() => db.prepare(`DELETE FROM style_profiles WHERE id = 'valorant'`).run()).toThrow(
      /non supprimable/u,
    );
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
    // Refus : seulement d'une version existante, une fois.
    const reject = db.prepare(
      `INSERT INTO style_profile_rejections (profile_id, version, request_id) VALUES ('gaming', ?, ?)`,
    );
    expect(() => reject.run(1, 'req-00000001')).toThrow(/FOREIGN KEY/u);
  });
});
