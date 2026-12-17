import { describe, expect, it } from 'vitest';
import { migrate, MIGRATIONS, openDatabase, type Db } from './db';

const h = (c: string) => c.repeat(64);

const insertImage = (db: Db) =>
  db
    .prepare(
      `INSERT INTO media_assets (id, kind, source_format, format, rel_path, preview_rel_path,
         preview_sha256, file_sha256, size_bytes, width, height, display_name, rights,
         normalizer_version)
       VALUES (?, 'image', 'png', 'png', 'assets/aa/a.png', 'assets/aa/a.preview.png', ?, ?, 10,
         64, 64, 'logo.png', 'own', 1)`,
    )
    .run(h('a'), h('b'), h('c'));

const insertSound = (db: Db) =>
  db
    .prepare(
      `INSERT INTO media_assets (id, kind, source_format, format, rel_path, file_sha256,
         size_bytes, duration_ms, peaks_json, display_name, rights, normalizer_version)
       VALUES (?, 'audio', 'mp3', 'wav', 'assets/dd/d.wav', ?, 20, 1500, '[0.1,0.2]', 'bip.mp3',
         'licensed', 1)`,
    )
    .run(h('d'), h('e'));

const video = (db: Db, o: { id: string; hasAudio: 0 | 1 | null; peaks: string | null }) =>
  db
    .prepare(
      `INSERT INTO media_assets (id, kind, source_format, format, rel_path, preview_rel_path,
         preview_sha256, file_sha256, size_bytes, width, height, duration_ms, peaks_json,
         display_name, rights, normalizer_version, has_audio)
       VALUES (?, 'video', 'mov', 'mp4', ?, ?, ?, ?, 1000, 1920, 1080, 4000, ?, 'intro.mov',
         'own', 1, ?)`,
    )
    .run(
      o.id,
      `assets/${o.id.slice(0, 2)}/${o.id}.mp4`,
      `assets/${o.id.slice(0, 2)}/${o.id}.preview.png`,
      h('f'),
      h('9'),
      o.peaks,
      o.hasAudio,
    );

describe('migration 19 : vidéos dans la bibliothèque', () => {
  it('appliquée sur une base v18 : images et sons recopiés à l’identique ; vidéos acceptées', () => {
    expect(MIGRATIONS[18]).toMatchObject({ version: 19, name: 'media_assets_video' });
    const db = openDatabase(':memory:', MIGRATIONS.slice(0, 18));
    insertImage(db);
    insertSound(db);
    const before = db.prepare('SELECT * FROM media_assets ORDER BY id').all();
    expect(migrate(db, MIGRATIONS.slice(0, 19))).toEqual([19]);
    const after = db.prepare('SELECT * FROM media_assets ORDER BY id').all() as Record<
      string,
      unknown
    >[];
    expect(after.map(({ has_audio, ...rest }) => (expect(has_audio).toBeNull(), rest))).toEqual(
      before,
    );

    video(db, { id: h('1'), hasAudio: 1, peaks: '[0.5]' });
    video(db, { id: h('2'), hasAudio: 0, peaks: null });
    expect(db.prepare(`SELECT count(*) AS n FROM media_assets WHERE kind = 'video'`).get()).toEqual(
      { n: 2 },
    );
    // Index et déclencheur recréés.
    expect(
      db
        .prepare(`SELECT name FROM sqlite_master WHERE tbl_name = 'media_assets' ORDER BY name`)
        .all(),
    ).toEqual(
      expect.arrayContaining([
        { name: 'media_assets_identity_frozen' },
        { name: 'media_assets_kind' },
      ]),
    );
  });

  it('contraintes des vidéos : son ⇔ forme d’onde, has_audio réservé aux vidéos, fichier immuable', () => {
    const db = openDatabase(':memory:');
    expect(() => video(db, { id: h('3'), hasAudio: 1, peaks: null })).toThrow(/CHECK/u);
    expect(() => video(db, { id: h('4'), hasAudio: 0, peaks: '[0.1]' })).toThrow(/CHECK/u);
    expect(() => video(db, { id: h('5'), hasAudio: null, peaks: null })).toThrow(/CHECK/u);
    insertSound(db);
    expect(() =>
      db.prepare(`UPDATE media_assets SET has_audio = 0 WHERE kind = 'audio'`).run(),
    ).toThrow(/immuable/u);
    video(db, { id: h('6'), hasAudio: 0, peaks: null });
    expect(() =>
      db.prepare(`UPDATE media_assets SET has_audio = 1 WHERE id = ?`).run(h('6')),
    ).toThrow(/immuable/u);
    // Le nom affiché reste modifiable (hors identité du fichier).
    db.prepare(`UPDATE media_assets SET display_name = 'Intro' WHERE id = ?`).run(h('6'));
  });
});
