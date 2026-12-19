/**
 * Profils de style (étape 10) : profils, versions (immuables), validations (ajout seul),
 * références (fichiers seulement référencés) et applications aux projets.
 */
import type Database from 'better-sqlite3';
import type { StyleFeatures } from '@acs/style';

export type StyleTargetType = 'gaming' | 'just_chatting' | 'reaction' | 'podcast' | 'irl' | 'mixed';

export interface StyleProfileRow {
  id: string;
  name: string;
  contentTypes: StyleTargetType[];
  /** Profil propre à un jeu (migration 15) ; null : tout jeu. */
  gameId: string | null;
  builtin: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StyleVersionRow {
  profileId: string;
  version: number;
  features: StyleFeatures;
  featuresHash: string;
  origin: 'learned' | 'manual';
  basedOnVersion: number | null;
  evidence: Record<string, unknown>;
  requestId: string;
  createdAt: string;
}

export interface StyleValidationRow {
  id: number;
  profileId: string;
  version: number;
  featuresHash: string;
  requestId: string;
  createdAt: string;
}

export interface StyleReferenceRow {
  id: string;
  kind: 'edited' | 'pair';
  label: string;
  sourcePath: string;
  fileName: string;
  fingerprint: string;
  rawPath: string | null;
  rawFileName: string | null;
  rawFingerprint: string | null;
  contentType: StyleTargetType | null;
  profileId: string | null;
  status: 'pending' | 'analyzing' | 'analyzed' | 'failed';
  analyzerVersion: string | null;
  analysis: Record<string, unknown> | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** Lus par la sonde locale (migration 15) ; null pour une référence importée avant. */
  durationMs: number | null;
  width: number | null;
  height: number | null;
  /**
   * `managed` : copie téléversée dans le stockage (chemin RELATIF au stockage) ;
   * `external` : fichier seulement référencé (références importées avant la migration 16).
   */
  sourceStorage: 'external' | 'managed';
  sizeBytes: number | null;
  rawStorage: 'external' | 'managed' | null;
  rawSizeBytes: number | null;
  /** Extrait du brut : début dans la vidéo brute d'origine et durée (null : fichier entier). */
  rawOffsetMs: number | null;
  rawDurationMs: number | null;
  createdAt: string;
  updatedAt: string;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const toProfile = (r: any): StyleProfileRow => ({
  id: r.id,
  name: r.name,
  contentTypes: JSON.parse(r.content_types_json),
  gameId: r.game_id ?? null,
  builtin: r.builtin === 1,
  archived: r.archived === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toVersion = (r: any): StyleVersionRow => ({
  profileId: r.profile_id,
  version: r.version,
  features: JSON.parse(r.features_json),
  featuresHash: r.features_hash,
  origin: r.origin,
  basedOnVersion: r.based_on_version,
  evidence: JSON.parse(r.evidence_json),
  requestId: r.request_id,
  createdAt: r.created_at,
});
const toValidation = (r: any): StyleValidationRow => ({
  id: r.id,
  profileId: r.profile_id,
  version: r.version,
  featuresHash: r.features_hash,
  requestId: r.request_id,
  createdAt: r.created_at,
});
const toReference = (r: any): StyleReferenceRow => ({
  id: r.id,
  kind: r.kind,
  label: r.label,
  sourcePath: r.source_path,
  fileName: r.file_name,
  fingerprint: r.fingerprint,
  rawPath: r.raw_path,
  rawFileName: r.raw_file_name,
  rawFingerprint: r.raw_fingerprint,
  contentType: r.content_type,
  profileId: r.profile_id,
  status: r.status,
  analyzerVersion: r.analyzer_version,
  analysis: r.analysis_json ? JSON.parse(r.analysis_json) : null,
  errorCode: r.error_code,
  errorMessage: r.error_message,
  durationMs: r.duration_ms ?? null,
  width: r.width ?? null,
  height: r.height ?? null,
  sourceStorage: r.source_storage ?? 'external',
  sizeBytes: r.size_bytes ?? null,
  rawStorage: r.raw_storage ?? (r.raw_path ? 'external' : null),
  rawSizeBytes: r.raw_size_bytes ?? null,
  rawOffsetMs: r.raw_offset_ms ?? null,
  rawDurationMs: r.raw_duration_ms ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
/* eslint-enable @typescript-eslint/no-explicit-any */

const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

export class StyleRepository {
  constructor(private readonly db: Database.Database) {}

  /* Profils */

  listProfiles(): StyleProfileRow[] {
    return this.db
      .prepare(
        `SELECT * FROM style_profiles ORDER BY builtin DESC,
           CASE id WHEN 'gaming' THEN 1 WHEN 'valorant' THEN 2 WHEN 'fortnite' THEN 3
                   WHEN 'minecraft' THEN 4 WHEN 'just_chatting' THEN 5 WHEN 'reaction' THEN 6
                   WHEN 'podcast' THEN 7 WHEN 'irl' THEN 8 WHEN 'mixed' THEN 9 ELSE 10 END,
           created_at, id`,
      )
      .all()
      .map(toProfile);
  }
  profile(id: string): StyleProfileRow | null {
    const r = this.db.prepare('SELECT * FROM style_profiles WHERE id = ?').get(id);
    return r ? toProfile(r) : null;
  }
  insertProfile(p: {
    id: string;
    name: string;
    contentTypes: StyleTargetType[];
    gameId: string | null;
  }) {
    this.db
      .prepare(
        'INSERT INTO style_profiles (id, name, content_types_json, game_id) VALUES (?, ?, ?, ?)',
      )
      .run(p.id, p.name, JSON.stringify(p.contentTypes), p.gameId);
  }
  /** Jeu d'un enregistrement (profil de jeu choisi à l'import) ; null s'il est inconnu. */
  recordingGame(recordingId: string): string | null {
    const r = this.db.prepare('SELECT game_id FROM recordings WHERE id = ?').get(recordingId) as
      { game_id: string } | undefined;
    return r?.game_id ?? null;
  }
  updateProfile(
    id: string,
    p: { name: string; contentTypes: StyleTargetType[]; archived: boolean },
  ) {
    this.db
      .prepare(
        `UPDATE style_profiles SET name = ?, content_types_json = ?, archived = ?, updated_at = ${NOW} WHERE id = ?`,
      )
      .run(p.name, JSON.stringify(p.contentTypes), p.archived ? 1 : 0, id);
  }

  /* Versions et validations */

  versions(profileId: string): StyleVersionRow[] {
    return this.db
      .prepare('SELECT * FROM style_profile_versions WHERE profile_id = ? ORDER BY version')
      .all(profileId)
      .map(toVersion);
  }
  version(profileId: string, version: number): StyleVersionRow | null {
    const r = this.db
      .prepare('SELECT * FROM style_profile_versions WHERE profile_id = ? AND version = ?')
      .get(profileId, version);
    return r ? toVersion(r) : null;
  }
  latestVersion(profileId: string): StyleVersionRow | null {
    const r = this.db
      .prepare(
        'SELECT * FROM style_profile_versions WHERE profile_id = ? ORDER BY version DESC LIMIT 1',
      )
      .get(profileId);
    return r ? toVersion(r) : null;
  }
  versionByRequest(requestId: string): StyleVersionRow | null {
    const r = this.db
      .prepare('SELECT * FROM style_profile_versions WHERE request_id = ?')
      .get(requestId);
    return r ? toVersion(r) : null;
  }
  insertVersion(v: Omit<StyleVersionRow, 'createdAt'>) {
    this.db
      .prepare(
        `INSERT INTO style_profile_versions
           (profile_id, version, features_json, features_hash, origin, based_on_version, evidence_json, request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        v.profileId,
        v.version,
        JSON.stringify(v.features),
        v.featuresHash,
        v.origin,
        v.basedOnVersion,
        JSON.stringify(v.evidence),
        v.requestId,
      );
  }
  /** Dernière version NON refusée (brouillon en attente ou version validée), base des éditions. */
  latestUsableVersion(profileId: string): StyleVersionRow | null {
    const r = this.db
      .prepare(
        `SELECT v.* FROM style_profile_versions v
          WHERE v.profile_id = ? AND NOT EXISTS (
            SELECT 1 FROM style_profile_rejections x
             WHERE x.profile_id = v.profile_id AND x.version = v.version)
          ORDER BY v.version DESC LIMIT 1`,
      )
      .get(profileId);
    return r ? toVersion(r) : null;
  }
  rejectedVersions(profileId: string): Set<number> {
    return new Set(
      (
        this.db
          .prepare('SELECT version FROM style_profile_rejections WHERE profile_id = ?')
          .all(profileId) as { version: number }[]
      ).map((r) => r.version),
    );
  }
  rejectionByRequest(requestId: string): { profileId: string; version: number } | null {
    const r = this.db
      .prepare(
        'SELECT profile_id AS profileId, version FROM style_profile_rejections WHERE request_id = ?',
      )
      .get(requestId) as { profileId: string; version: number } | undefined;
    return r ?? null;
  }
  insertRejection(v: { profileId: string; version: number; requestId: string }) {
    this.db
      .prepare(
        'INSERT INTO style_profile_rejections (profile_id, version, request_id) VALUES (?, ?, ?)',
      )
      .run(v.profileId, v.version, v.requestId);
  }
  latestValidation(profileId: string): StyleValidationRow | null {
    const r = this.db
      .prepare(
        'SELECT * FROM style_profile_validations WHERE profile_id = ? ORDER BY id DESC LIMIT 1',
      )
      .get(profileId);
    return r ? toValidation(r) : null;
  }
  validations(profileId: string): StyleValidationRow[] {
    return this.db
      .prepare('SELECT * FROM style_profile_validations WHERE profile_id = ? ORDER BY id')
      .all(profileId)
      .map(toValidation);
  }
  validationByRequest(requestId: string): StyleValidationRow | null {
    const r = this.db
      .prepare('SELECT * FROM style_profile_validations WHERE request_id = ?')
      .get(requestId);
    return r ? toValidation(r) : null;
  }
  insertValidation(v: {
    profileId: string;
    version: number;
    featuresHash: string;
    requestId: string;
  }) {
    this.db
      .prepare(
        'INSERT INTO style_profile_validations (profile_id, version, features_hash, request_id) VALUES (?, ?, ?, ?)',
      )
      .run(v.profileId, v.version, v.featuresHash, v.requestId);
  }

  /* Références */

  listReferences(): StyleReferenceRow[] {
    return this.db
      .prepare('SELECT * FROM style_references ORDER BY created_at DESC, id')
      .all()
      .map(toReference);
  }
  reference(id: string): StyleReferenceRow | null {
    const r = this.db.prepare('SELECT * FROM style_references WHERE id = ?').get(id);
    return r ? toReference(r) : null;
  }
  referenceByFiles(fingerprint: string, rawFingerprint: string | null): StyleReferenceRow | null {
    const r = this.db
      .prepare(
        "SELECT * FROM style_references WHERE fingerprint = ? AND IFNULL(raw_fingerprint, '') = ?",
      )
      .get(fingerprint, rawFingerprint ?? '');
    return r ? toReference(r) : null;
  }
  referenceByFingerprint(fingerprint: string): StyleReferenceRow | null {
    const r = this.db
      .prepare('SELECT * FROM style_references WHERE fingerprint = ? ORDER BY created_at LIMIT 1')
      .get(fingerprint);
    return r ? toReference(r) : null;
  }
  referencesForProfile(profileId: string): StyleReferenceRow[] {
    return this.db
      .prepare(
        "SELECT * FROM style_references WHERE profile_id = ? AND status = 'analyzed' ORDER BY created_at, id",
      )
      .all(profileId)
      .map(toReference);
  }
  /** Toutes les références d'un profil, analysées localement ou non (analyse visuelle, PR D). */
  allReferencesForProfile(profileId: string): StyleReferenceRow[] {
    return this.db
      .prepare('SELECT * FROM style_references WHERE profile_id = ? ORDER BY created_at, id')
      .all(profileId)
      .map(toReference);
  }
  insertReference(
    r: Pick<
      StyleReferenceRow,
      | 'id'
      | 'kind'
      | 'label'
      | 'sourcePath'
      | 'fileName'
      | 'fingerprint'
      | 'rawPath'
      | 'rawFileName'
      | 'rawFingerprint'
      | 'contentType'
      | 'profileId'
      | 'durationMs'
      | 'width'
      | 'height'
    > &
      Partial<Pick<StyleReferenceRow, 'sourceStorage' | 'sizeBytes'>>,
  ) {
    this.db
      .prepare(
        `INSERT INTO style_references
           (id, kind, label, source_path, file_name, fingerprint, raw_path, raw_file_name, raw_fingerprint, content_type, profile_id,
            duration_ms, width, height, source_storage, size_bytes, raw_storage)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.kind,
        r.label,
        r.sourcePath,
        r.fileName,
        r.fingerprint,
        r.rawPath,
        r.rawFileName,
        r.rawFingerprint,
        r.contentType,
        r.profileId,
        r.durationMs,
        r.width,
        r.height,
        r.sourceStorage ?? 'external',
        r.sizeBytes ?? null,
        r.rawPath ? 'external' : null,
      );
  }
  /**
   * Associe (ou retire, `raw = null`) la vidéo brute : la référence devient une paire (ou une
   * référence seule). L'analyse précédente est conservée mais la référence repasse « en
   * attente » : elle ne reflète plus les fichiers associés.
   */
  setReferenceRaw(
    id: string,
    raw: {
      rel: string;
      fileName: string;
      fingerprint: string;
      sizeBytes: number;
      offsetMs: number | null;
      durationMs: number | null;
    } | null,
  ) {
    this.db
      .prepare(
        `UPDATE style_references SET kind = ?, raw_path = ?, raw_file_name = ?, raw_fingerprint = ?,
           raw_storage = ?, raw_size_bytes = ?, raw_offset_ms = ?, raw_duration_ms = ?,
           status = CASE WHEN status = 'analyzing' THEN status ELSE 'pending' END,
           error_code = NULL, error_message = NULL, updated_at = ${NOW}
         WHERE id = ?`,
      )
      .run(
        raw ? 'pair' : 'edited',
        raw?.rel ?? null,
        raw?.fileName ?? null,
        raw?.fingerprint ?? null,
        raw ? 'managed' : null,
        raw?.sizeBytes ?? null,
        raw?.offsetMs ?? null,
        raw?.durationMs ?? null,
        id,
      );
  }
  /** Octets occupés dans le stockage géré (copies téléversées uniquement). */
  managedUsage(): { editedBytes: number; rawBytes: number; managed: number; external: number } {
    const r = this.db
      .prepare(
        `SELECT
           IFNULL(SUM(CASE WHEN source_storage = 'managed' THEN size_bytes END), 0) AS edited,
           IFNULL(SUM(CASE WHEN raw_storage = 'managed' THEN raw_size_bytes END), 0) AS raw,
           SUM(source_storage = 'managed') AS managed,
           SUM(source_storage = 'external') AS external
         FROM style_references`,
      )
      .get() as { edited: number; raw: number; managed: number | null; external: number | null };
    return {
      editedBytes: r.edited,
      rawBytes: r.raw,
      managed: r.managed ?? 0,
      external: r.external ?? 0,
    };
  }
  /** Complète durée et dimensions (références importées avant la migration 15). */
  setReferenceMedia(
    id: string,
    m: { durationMs: number; width: number | null; height: number | null },
  ) {
    this.db
      .prepare(
        `UPDATE style_references SET duration_ms = ?, width = COALESCE(?, width), height = COALESCE(?, height),
           updated_at = ${NOW} WHERE id = ?`,
      )
      .run(m.durationMs, m.width, m.height, id);
  }
  updateReference(
    id: string,
    p: { label: string; profileId: string | null; contentType: StyleTargetType | null },
  ) {
    this.db
      .prepare(
        `UPDATE style_references SET label = ?, profile_id = ?, content_type = ?, updated_at = ${NOW} WHERE id = ?`,
      )
      .run(p.label, p.profileId, p.contentType, id);
  }
  setReferenceStatus(
    id: string,
    s:
      | { status: 'analyzing' | 'pending' }
      | { status: 'analyzed'; analyzerVersion: string; analysis: Record<string, unknown> }
      | { status: 'failed'; code: string; message: string },
  ) {
    if (s.status === 'analyzed') {
      this.db
        .prepare(
          `UPDATE style_references SET status = 'analyzed', analyzer_version = ?, analysis_json = ?,
             error_code = NULL, error_message = NULL, updated_at = ${NOW} WHERE id = ?`,
        )
        .run(s.analyzerVersion, JSON.stringify(s.analysis), id);
    } else if (s.status === 'failed') {
      this.db
        .prepare(
          `UPDATE style_references SET status = 'failed', error_code = ?, error_message = ?, updated_at = ${NOW} WHERE id = ?`,
        )
        .run(s.code, s.message.slice(0, 500), id);
    } else {
      this.db
        .prepare(`UPDATE style_references SET status = ?, updated_at = ${NOW} WHERE id = ?`)
        .run(s.status, id);
    }
  }
  deleteReference(id: string) {
    this.db.prepare('DELETE FROM style_references WHERE id = ?').run(id);
  }
  /** Analyses « en cours » interrompues (redémarrage) : à relancer. */
  recoverStale(): number {
    return this.db
      .prepare(
        `UPDATE style_references SET status = 'pending', updated_at = ${NOW} WHERE status = 'analyzing'`,
      )
      .run().changes;
  }

  /* Applications */

  insertApplication(a: {
    projectId: string;
    profileId: string;
    version: number;
    contentType: string;
    applied: Record<string, unknown>;
  }) {
    this.db
      .prepare(
        'INSERT INTO style_applications (project_id, profile_id, version, content_type, applied_json) VALUES (?, ?, ?, ?, ?)',
      )
      .run(a.projectId, a.profileId, a.version, a.contentType, JSON.stringify(a.applied));
  }
  application(projectId: string) {
    const r = this.db
      .prepare('SELECT * FROM style_applications WHERE project_id = ?')
      .get(projectId) as
      | {
          profile_id: string;
          version: number;
          content_type: string;
          applied_json: string;
          created_at: string;
        }
      | undefined;
    return r
      ? {
          profileId: r.profile_id,
          version: r.version,
          contentType: r.content_type,
          applied: JSON.parse(r.applied_json) as Record<string, unknown>,
          createdAt: r.created_at,
        }
      : null;
  }
  applicationCount(profileId: string): number {
    return (
      this.db
        .prepare('SELECT count(*) AS n FROM style_applications WHERE profile_id = ?')
        .get(profileId) as {
        n: number;
      }
    ).n;
  }
  /** Projets modifiés par le créateur (au moins une entrée au journal d'édition). */
  editedProjects(): { projectId: string; recordingId: string; proposalId: string }[] {
    return this.db
      .prepare(
        `SELECT p.id AS projectId, p.recording_id AS recordingId, p.proposal_id AS proposalId
           FROM clip_projects p JOIN clip_project_heads h ON h.project_id = p.id
          WHERE h.head_seq > 1 ORDER BY p.created_at, p.id`,
      )
      .all() as { projectId: string; recordingId: string; proposalId: string }[];
  }
}
