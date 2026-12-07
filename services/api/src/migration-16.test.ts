import { describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS, openDatabase } from './db';

describe('migration 16 : copies gérées des références, vidéo brute facultative', () => {
  it('appliquée sur une base v15 : références existantes conservées (fichiers seulement référencés)', () => {
    expect(MIGRATIONS[15]).toMatchObject({ version: 16, name: 'style_reference_managed_storage' });
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 15));
    db.prepare(
      `INSERT INTO style_references (id, kind, label, source_path, file_name, fingerprint)
       VALUES ('seule', 'edited', 'a.mp4', '/v/a.mp4', 'a.mp4', 'fp1')`,
    ).run();
    db.prepare(
      `INSERT INTO style_references (id, kind, label, source_path, file_name, fingerprint,
         raw_path, raw_file_name, raw_fingerprint)
       VALUES ('paire', 'pair', 'b.mp4', '/v/b.mp4', 'b.mp4', 'fp2', '/v/brut.mkv', 'brut.mkv', 'fp3')`,
    ).run();
    expect(migrate(db, MIGRATIONS.slice(0, 16))).toEqual([16]);
    expect(
      db
        .prepare(
          `SELECT id, source_path, source_storage, size_bytes, raw_path, raw_storage, raw_offset_ms
           FROM style_references ORDER BY id`,
        )
        .all(),
    ).toEqual([
      {
        id: 'paire',
        source_path: '/v/b.mp4',
        source_storage: 'external',
        size_bytes: null,
        raw_path: '/v/brut.mkv',
        raw_storage: 'external',
        raw_offset_ms: null,
      },
      {
        id: 'seule',
        source_path: '/v/a.mp4',
        source_storage: 'external',
        size_bytes: null,
        raw_path: null,
        raw_storage: null,
        raw_offset_ms: null,
      },
    ]);
  });

  it('vidéo montée immuable ; vidéo brute associable et retirable ; valeurs contrôlées', () => {
    const db = openDatabase(':memory:');
    db.prepare(
      `INSERT INTO style_references (id, kind, label, source_path, file_name, fingerprint,
         source_storage, size_bytes)
       VALUES ('r', 'edited', 'a.mp4', 'style-references/r/r-edited.mp4', 'a.mp4', 'fp', 'managed', 10)`,
    ).run();
    for (const sql of [
      `UPDATE style_references SET source_path = 'autre.mp4'`,
      `UPDATE style_references SET fingerprint = 'autre'`,
      `UPDATE style_references SET source_storage = 'external'`,
    ]) {
      expect(() => db.prepare(sql).run()).toThrow(/vidéo montée d’une référence immuable/u);
    }
    // Brut associé puis retiré : la paire suit (contraintes de l'étape 10 conservées).
    db.prepare(
      `UPDATE style_references SET kind = 'pair', raw_path = 'x-raw.mkv', raw_fingerprint = 'fr',
         raw_storage = 'managed', raw_size_bytes = 5, raw_offset_ms = 3000, raw_duration_ms = 27000`,
    ).run();
    expect(() => db.prepare(`UPDATE style_references SET kind = 'edited'`).run()).toThrow(/CHECK/u);
    db.prepare(
      `UPDATE style_references SET kind = 'edited', raw_path = NULL, raw_fingerprint = NULL,
         raw_storage = NULL, raw_size_bytes = NULL, raw_offset_ms = NULL, raw_duration_ms = NULL`,
    ).run();
    for (const sql of [
      `UPDATE style_references SET size_bytes = -1`,
      `UPDATE style_references SET raw_offset_ms = -1`,
      `UPDATE style_references SET raw_duration_ms = 0`,
      `UPDATE style_references SET raw_storage = 'cloud'`,
    ]) {
      expect(() => db.prepare(sql).run()).toThrow(/CHECK/u);
    }
    expect(() =>
      db
        .prepare(
          `INSERT INTO style_references (id, kind, label, source_path, file_name, fingerprint, source_storage)
           VALUES ('s', 'edited', 'b', 'b', 'b', 'fp2', 'ailleurs')`,
        )
        .run(),
    ).toThrow(/CHECK/u);
  });
});
