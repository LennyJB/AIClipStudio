import { describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS, openDatabase } from './db';

const addRecording = (db: ReturnType<typeof openDatabase>, id = 'rec1') =>
  db
    .prepare(
      `INSERT INTO recordings (id, source_path, file_name, size_bytes, mtime_ms, fingerprint, container,
         duration_sec, duration_source, game_id, media_info_json) VALUES
       (?, '/videos/a.mkv', 'a.mkv', 10, 1, ?, 'mkv', 60, 'format', 'generic', '{}')`,
    )
    .run(id, `fp-${id}`);

describe('migration 14 : retrait des enregistrements, voix des joueurs en jeu', () => {
  it('appliquée sur une base v13 : enregistrements existants actifs (removed_at nul)', () => {
    expect(MIGRATIONS[13]).toMatchObject({ version: 14, name: 'recording_removal_game_voices' });
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 13));
    addRecording(db);
    expect(migrate(db, MIGRATIONS.slice(0, 14))).toEqual([14]);
    expect(db.prepare('SELECT removed_at FROM recordings').get()).toEqual({ removed_at: null });
  });

  it('journal des retraits en ajout seul, action contrôlée, JSON valide', () => {
    const db = openDatabase(':memory:');
    addRecording(db);
    const ins = db.prepare(
      `INSERT INTO recording_removals (recording_id, action, file_name, summary_json) VALUES ('rec1', ?, 'a.mkv', ?)`,
    );
    ins.run('removed', '{"transcriptions":2}');
    expect(() => ins.run('supprime', '{}')).toThrow(/CHECK/u);
    expect(() => ins.run('restored', 'pas du json')).toThrow(/CHECK/u);
    expect(() => db.prepare(`UPDATE recording_removals SET action = 'restored'`).run()).toThrow(
      /ajout seul/u,
    );
    expect(() => db.prepare('DELETE FROM recording_removals').run()).toThrow(/ajout seul/u);
  });

  it('voix des joueurs : désactivées par défaut, valeurs contrôlées', () => {
    const db = openDatabase(':memory:');
    addRecording(db);
    db.prepare(
      `INSERT INTO audio_tracks (recording_id, audio_index, stream_index, role, role_source)
       VALUES ('rec1', 0, 1, 'game', 'title')`,
    ).run();
    expect(db.prepare('SELECT transcribe_voices FROM audio_tracks').get()).toEqual({
      transcribe_voices: 0,
    });
    expect(() => db.prepare('UPDATE audio_tracks SET transcribe_voices = 2').run()).toThrow(
      /CHECK/u,
    );
    db.prepare(`INSERT INTO recording_analysis_settings (recording_id) VALUES ('rec1')`).run();
    expect(
      db.prepare('SELECT game_voices_text_allowed AS g FROM recording_analysis_settings').get(),
    ).toEqual({ g: 0 });
  });
});
