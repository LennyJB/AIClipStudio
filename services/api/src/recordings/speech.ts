/**
 * Mesure de PAROLE sur une piste (aide à la décision pour la piste « Jeu ») : y a-t-il des voix ?
 *
 * Échantillonnage : 12 extraits de 20 s répartis sur l'enregistrement (4 min lues au lieu de
 * plusieurs heures), extraits par FFmpeg depuis l'original en lecture seule, en WAV 16 kHz mono
 * temporaires sous `processing/`, puis mesurés par le détecteur de parole de Faster-Whisper
 * (Silero VAD) via le worker Python. Aucun texte, aucune transcription, rien d'envoyé.
 *
 * Ce n'est qu'une MESURE : des dialogues de personnages ou une cinématique comptent aussi comme
 * de la parole. Le créateur décide seul (case « voix de joueurs à transcrire »).
 */
import { mkdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { assertSafeOutputPath, runProcess } from '@acs/media';
import { AppError } from '@acs/shared';
import { WORKER_SCRIPT } from '@acs/transcription';
import type { AppContext } from '../context';
import type { JobHandler, JobRunner } from '../jobs/runner';
import { JobRepository, RecordingRepository, type JobDto } from './repository';

export const SPEECH_SAMPLES = 12;
export const SPEECH_SAMPLE_MS = 20_000;

export interface SpeechMeasure {
  audioIndex: number;
  samples: { startMs: number; totalMs: number; speechMs: number }[];
  sampledMs: number;
  speechMs: number;
  /** Part de parole mesurée sur les extraits (0..1). */
  ratio: number;
  measuredAt: string;
}

const Params = z.object({ recordingId: z.uuid(), audioIndex: z.number().int().min(0) }).strict();
const WorkerOutput = z.object({
  files: z.array(z.object({ totalMs: z.number().int().min(0), speechMs: z.number().int().min(0) })),
});

/** Débuts des extraits, répartis uniformément (bords exclus), en temps source. */
export function sampleStarts(durationMs: number, count = SPEECH_SAMPLES, lenMs = SPEECH_SAMPLE_MS) {
  if (durationMs <= lenMs) return [0];
  const n = Math.max(1, Math.min(count, Math.floor(durationMs / lenMs)));
  const step = (durationMs - lenMs) / (n + 1);
  return Array.from({ length: n }, (_, i) => Math.round(step * (i + 1)));
}

export class TrackSpeechService {
  private readonly recordings: RecordingRepository;
  private readonly jobs: JobRepository;

  constructor(
    private readonly ctx: AppContext,
    private readonly runnerRef: () => JobRunner,
  ) {
    this.recordings = new RecordingRepository(ctx.db);
    this.jobs = new JobRepository(ctx.db);
  }

  private targetKey(recordingId: string, audioIndex: number) {
    return `measure_track_speech:${recordingId}:${audioIndex}`;
  }

  /** Lance (ou rejoint) la mesure d'une piste. */
  request(recordingId: string, audioIndex: number): { job: JobDto; created: boolean } {
    const rec = this.recordings.get(recordingId);
    if (!rec || rec.removedAt) throw new AppError('NOT_FOUND', 'Enregistrement introuvable');
    if (!rec.audioTracks.some((t) => t.audioIndex === audioIndex)) {
      throw new AppError('NOT_FOUND', `Piste ${audioIndex + 1} absente de cet enregistrement`);
    }
    if (rec.durationSec === null) {
      throw new AppError(
        'VALIDATION_FAILED',
        'Durée de l’enregistrement inconnue : mesure impossible',
      );
    }
    return this.runnerRef().enqueue({
      type: 'measure_track_speech',
      lane: 'interactive',
      targetKey: this.targetKey(recordingId, audioIndex),
      recordingId,
      params: { recordingId, audioIndex },
    });
  }

  /** Dernière mesure réussie de chaque piste (null si jamais mesurée). */
  latest(recordingId: string): Map<number, SpeechMeasure> {
    const out = new Map<number, SpeechMeasure>();
    for (const j of this.jobs.listForRecording(recordingId)) {
      if (j.type !== 'measure_track_speech' || j.status !== 'succeeded') continue;
      const r = j.result as SpeechMeasure | null;
      if (r && !out.has(r.audioIndex)) out.set(r.audioIndex, r);
    }
    return out;
  }

  /** Mesure en cours (ou en attente) par piste. */
  active(recordingId: string): Map<number, JobDto> {
    const out = new Map<number, JobDto>();
    for (const j of this.jobs.listForRecording(recordingId)) {
      if (j.type !== 'measure_track_speech' || !['queued', 'running'].includes(j.status)) continue;
      const p = Params.safeParse(j.params);
      if (p.success) out.set(p.data.audioIndex, j);
    }
    return out;
  }

  private workerCommand(): string[] {
    return (
      this.ctx.config.whisper.workerCommand ?? [this.ctx.config.tools.python, '-u', WORKER_SCRIPT]
    );
  }

  handlers(): { measure_track_speech: JobHandler } {
    return {
      measure_track_speech: async (job, hctx) => {
        const p = Params.parse(job.params);
        const rec = this.recordings.get(p.recordingId);
        const src = this.recordings.getSource(p.recordingId);
        if (!rec || !src || rec.removedAt)
          throw new AppError('NOT_FOUND', 'Enregistrement introuvable');
        const durationMs = Math.round((rec.durationSec ?? 0) * 1000);
        const starts = sampleStarts(durationMs);
        const dir = path.join(
          this.ctx.config.paths.processing,
          p.recordingId,
          'speech',
          `a${p.audioIndex}`,
        );
        await mkdir(dir, { recursive: true });
        const files: string[] = [];
        try {
          for (const [i, startMs] of starts.entries()) {
            if (hctx.signal.aborted) throw new AppError('CANCELLED', 'Mesure annulée');
            const out = path.join(dir, `w${i}.wav`);
            const part = `${out}.part`;
            assertSafeOutputPath(part, this.ctx.config.paths.processing, src.sourcePath);
            const res = await runProcess(
              this.ctx.config.tools.ffmpeg,
              [
                '-v',
                'error',
                '-nostdin',
                '-y',
                '-ss',
                String(startMs / 1000),
                '-t',
                String(SPEECH_SAMPLE_MS / 1000),
                '-i',
                src.sourcePath,
                '-map',
                `0:a:${p.audioIndex}`,
                '-ac',
                '1',
                '-ar',
                '16000',
                '-c:a',
                'pcm_s16le',
                '-f',
                'wav',
                part,
              ],
              { signal: hctx.signal, captureStdout: false },
            );
            if (res.aborted) throw new AppError('CANCELLED', 'Mesure annulée');
            if (res.exitCode !== 0) {
              throw new AppError(
                'INTERNAL',
                `Extraction impossible : ${res.stderrTail.slice(-300)}`,
              );
            }
            await rename(part, out);
            files.push(out);
            hctx.reportProgress(((i + 1) / starts.length) * 0.8);
          }
          const [cmd, ...args] = this.workerCommand();
          const res = await runProcess(cmd!, [...args, '--speech', ...files], {
            signal: hctx.signal,
          });
          if (res.aborted) throw new AppError('CANCELLED', 'Mesure annulée');
          if (res.exitCode !== 0) {
            throw new AppError(
              'INTERNAL',
              `Mesure de parole impossible : ${res.stderrTail.slice(-300)}`,
            );
          }
          const parsed = WorkerOutput.parse(
            JSON.parse(res.stdout.trim().split(/\r?\n/u).pop() ?? ''),
          );
          if (parsed.files.length !== files.length) {
            throw new AppError('INTERNAL', 'Réponse inattendue du worker (nombre d’extraits)');
          }
          const samples = parsed.files.map((f, i) => ({ startMs: starts[i]!, ...f }));
          const sampledMs = samples.reduce((s, x) => s + x.totalMs, 0);
          const speechMs = samples.reduce((s, x) => s + x.speechMs, 0);
          const measure: SpeechMeasure = {
            audioIndex: p.audioIndex,
            samples,
            sampledMs,
            speechMs,
            ratio: sampledMs ? Math.round((speechMs / sampledMs) * 1000) / 1000 : 0,
            measuredAt: new Date().toISOString(),
          };
          return measure;
        } finally {
          // Extraits temporaires : jamais conservés (dossier parent retiré s'il est vide).
          await rm(dir, { recursive: true, force: true });
          await rmdir(path.dirname(dir)).catch(() => undefined);
        }
      },
    };
  }
}
