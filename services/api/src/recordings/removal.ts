/**
 * Retrait d'un enregistrement (migration 14, docs/architecture.md § 20).
 *
 * La ligne de l'enregistrement est CONSERVÉE et masquée : des journaux en ajout seul la
 * référencent (accords d'export audio), et ils ne doivent jamais être réécrits. Tout le reste de ce
 * qui a été produit à partir de l'enregistrement est effacé, dans une seule transaction prise sous
 * le verrou d'écriture (`BEGIN IMMEDIATE`) :
 *  - transcriptions (segments, blocs), détections et corrections de type de contenu ;
 *  - analyses (repérage, appels, propositions, décisions courantes, moments de revue) ;
 *  - projets de clip (révisions, journal d'édition, rendus en base, style appliqué) ;
 *  - réglages d'analyse, manifestes d'intégrité, dérivés (WAV, vidéos de travail…), traitements
 *    terminés.
 * Puis les FICHIERS régénérables (dérivés sous `processing/`, contenu préparé sous `analysis/`).
 *
 * Jamais touchés : l'original (jamais, par aucun code), les fichiers exportés (`exports/`), les
 * journaux en ajout seul (accords d'export, historique des décisions de revue).
 *
 * Refusé tant qu'un traitement de l'enregistrement est actif, qu'un rendu est en cours ou qu'un
 * éditeur tient un bail sur l'un de ses fichiers : rien n'est interrompu ni supprimé sous ses pieds.
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { isInside } from '@acs/media';
import { AppError } from '@acs/shared';
import type { AppContext } from '../context';
import { NOW } from './repository';
import { toAbs } from '../storage/paths';

export interface RemovalSummary {
  transcriptions: number;
  analyses: number;
  proposals: number;
  clipProjects: number;
  renders: number;
  contentDetections: number;
  derivatives: number;
  jobs: number;
}

export interface RemovalBlocker {
  kind: 'job' | 'render' | 'editor';
  detail: string;
}

export interface RemovalPreview {
  recordingId: string;
  fileName: string;
  /** Ce qui sera effacé (nombres de lignes principales). */
  willDelete: RemovalSummary;
  /** Ce qui est toujours conservé, expliqué au créateur. */
  kept: string[];
  /** Raisons qui empêchent le retrait maintenant (vide : retrait possible). */
  blockers: RemovalBlocker[];
}

const KEPT = [
  'la vidéo originale (jamais modifiée ni supprimée)',
  'les clips déjà exportés (dossier storage/exports)',
  'l’historique des accords d’export et des décisions de revue (journaux non modifiables)',
];

const count = (db: AppContext['db'], sql: string, id: string) =>
  (db.prepare(sql).get(id) as { n: number }).n;

export class RecordingRemovalService {
  constructor(private readonly ctx: AppContext) {}

  private recording(id: string) {
    const row = this.ctx.db
      .prepare('SELECT id, file_name, removed_at FROM recordings WHERE id = ?')
      .get(id) as { id: string; file_name: string; removed_at: string | null } | undefined;
    if (!row || row.removed_at) throw new AppError('NOT_FOUND', 'Enregistrement introuvable');
    return row;
  }

  private summary(id: string): RemovalSummary {
    const db = this.ctx.db;
    return {
      transcriptions: count(db, 'SELECT count(*) n FROM transcriptions WHERE recording_id = ?', id),
      analyses: count(db, 'SELECT count(*) n FROM analysis_runs WHERE recording_id = ?', id),
      proposals: count(db, 'SELECT count(*) n FROM clip_proposals WHERE recording_id = ?', id),
      clipProjects: count(db, 'SELECT count(*) n FROM clip_projects WHERE recording_id = ?', id),
      renders: count(
        db,
        `SELECT count(*) n FROM clip_renders r JOIN clip_projects p ON p.id = r.project_id
         WHERE p.recording_id = ?`,
        id,
      ),
      contentDetections: count(
        db,
        'SELECT count(*) n FROM content_detections WHERE recording_id = ?',
        id,
      ),
      derivatives: count(db, 'SELECT count(*) n FROM media_derivatives WHERE recording_id = ?', id),
      jobs: count(db, 'SELECT count(*) n FROM jobs WHERE recording_id = ?', id),
    };
  }

  private blockers(id: string): RemovalBlocker[] {
    const db = this.ctx.db;
    const out: RemovalBlocker[] = [];
    const jobs = db
      .prepare(`SELECT type FROM jobs WHERE recording_id = ? AND status IN ('queued','running')`)
      .all(id) as { type: string }[];
    for (const j of jobs) out.push({ kind: 'job', detail: `traitement en cours : ${j.type}` });
    const renders = count(
      db,
      `SELECT count(*) n FROM clip_renders r JOIN clip_projects p ON p.id = r.project_id
       WHERE p.recording_id = ? AND r.status IN ('queued','running','finalizing')`,
      id,
    );
    if (renders) out.push({ kind: 'render', detail: `${renders} rendu(s) de clip en cours` });
    // Bail encore valide sur un fichier de l'enregistrement : un éditeur est ouvert.
    const held = (
      db
        .prepare(
          `SELECT count(DISTINCT l.holder) n FROM derivative_leases l
           JOIN media_derivatives d ON d.cache_key = l.cache_key
           WHERE d.recording_id = ? AND l.expires_at > ?`,
        )
        .get(id, new Date().toISOString()) as { n: number }
    ).n;
    if (held)
      out.push({ kind: 'editor', detail: 'un éditeur de clip est ouvert sur cet enregistrement' });
    return out;
  }

  /** Ce que le retrait effacera, ce qu'il conserve, et ce qui l'empêche (sans rien modifier). */
  preview(id: string): RemovalPreview {
    const rec = this.recording(id);
    return {
      recordingId: id,
      fileName: rec.file_name,
      willDelete: this.summary(id),
      kept: KEPT,
      blockers: this.blockers(id),
    };
  }

  /**
   * Retire l'enregistrement. `confirmFileName` doit être exactement son nom de fichier : une
   * confirmation explicite, impossible à envoyer par erreur pour un autre enregistrement.
   */
  async remove(
    id: string,
    confirmFileName: string,
  ): Promise<RemovalPreview & { removedAt: string }> {
    const db = this.ctx.db;
    const result = db
      .transaction(() => {
        const rec = this.recording(id);
        if (confirmFileName !== rec.file_name) {
          throw new AppError(
            'VALIDATION_FAILED',
            'Confirmation invalide : le nom du fichier ne correspond pas',
          );
        }
        const blockers = this.blockers(id);
        if (blockers.length) {
          throw new AppError(
            'CONFLICT',
            `Retrait impossible pour l’instant : ${blockers.map((b) => b.detail).join(' ; ')}`,
            { details: { blockers } },
          );
        }
        const summary = this.summary(id);
        const files = (
          db.prepare('SELECT rel_path FROM media_derivatives WHERE recording_id = ?').all(id) as {
            rel_path: string;
          }[]
        ).map((r) => r.rel_path);

        // Ordre imposé par les clés étrangères sans cascade : projets (→ propositions), puis
        // corrections (→ détections). Les journaux en ajout seul n'ont pas de clé étrangère vers
        // ces tables : ils ne bloquent rien et restent intacts.
        db.prepare('DELETE FROM clip_projects WHERE recording_id = ?').run(id);
        db.prepare('DELETE FROM analysis_runs WHERE recording_id = ?').run(id);
        db.prepare('DELETE FROM clip_proposals WHERE recording_id = ?').run(id);
        db.prepare('DELETE FROM review_moments WHERE recording_id = ?').run(id);
        db.prepare('DELETE FROM transcriptions WHERE recording_id = ?').run(id);
        db.prepare('DELETE FROM content_corrections WHERE recording_id = ?').run(id);
        db.prepare('DELETE FROM content_detections WHERE recording_id = ?').run(id);
        db.prepare('DELETE FROM recording_analysis_settings WHERE recording_id = ?').run(id);
        db.prepare('DELETE FROM source_integrity_manifests WHERE recording_id = ?').run(id);
        db.prepare('DELETE FROM media_derivatives WHERE recording_id = ?').run(id);
        db.prepare('DELETE FROM jobs WHERE recording_id = ?').run(id);
        db.prepare(
          `UPDATE recordings SET removed_at = ${NOW}, updated_at = ${NOW} WHERE id = ?`,
        ).run(id);
        db.prepare(
          `INSERT INTO recording_removals (recording_id, action, file_name, summary_json)
           VALUES (?, 'removed', ?, ?)`,
        ).run(id, rec.file_name, JSON.stringify(summary));
        const removedAt = (
          db.prepare('SELECT removed_at FROM recordings WHERE id = ?').get(id) as {
            removed_at: string;
          }
        ).removed_at;
        return { rec, summary, files, removedAt };
      })
      .immediate();

    // Fichiers régénérables : seulement sous processing/ et analysis/ (chemins revérifiés).
    const { storage, processing } = this.ctx.config.paths;
    for (const rel of result.files) {
      const abs = toAbs(storage, rel);
      if (isInside(processing, abs)) await rm(abs, { force: true });
    }
    const analysisDir = path.join(this.ctx.config.analysis.outputDir, id);
    if (isInside(this.ctx.config.analysis.outputDir, analysisDir)) {
      await rm(analysisDir, { recursive: true, force: true });
    }
    this.ctx.log.info(
      { recordingId: id, fileName: result.rec.file_name, deleted: result.summary },
      'Enregistrement retiré (original et exports conservés)',
    );
    return {
      recordingId: id,
      fileName: result.rec.file_name,
      willDelete: result.summary,
      kept: KEPT,
      blockers: [],
      removedAt: result.removedAt,
    };
  }
}
