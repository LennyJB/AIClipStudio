import type { TrackProgress, TranscriptionProgressDetail, TranscriptionStage } from '@acs/shared';
import { explainCudaFailure } from '@acs/transcription';

/** Part de la progression globale réservée à la préparation de l'audio d'entrée (WAV). */
export const AUDIO_STAGE_SHARE = 0.05;
/**
 * Vitesse et temps restant ne sont affichés qu'à partir de ces seuils : en deçà, la mesure
 * (chargement, premier bloc) n'est pas représentative et serait trompeuse.
 */
export const MIN_MEASURED_AUDIO_MS = 60_000;
export const MIN_MEASURED_ELAPSED_MS = 10_000;

export interface TrackInput {
  audioIndex: number;
  transcriptionId: string;
  /** Point de reprise (ms source) : ce qui est déjà transcrit avant ce traitement. */
  checkpointMs: number;
  completed: boolean;
}

/**
 * Suivi MESURÉ d'un traitement de transcription (aucune valeur fictive) :
 *  - progression globale = audio d'entrée (5 %) puis position atteinte dans chaque piste ;
 *  - vitesse = audio transcrit PENDANT ce traitement / temps écoulé depuis le début de la
 *    transcription (chargement du modèle exclu) ; temps restant = audio restant / vitesse ;
 *  - périphérique = celui annoncé par le worker après son inférence de contrôle.
 * Le résultat (`detail()`) est persisté avec le traitement et relu par l'interface.
 */
export class TranscriptionProgressTracker {
  private stage: TranscriptionStage = 'audio';
  private audioRatio = 0;
  private readonly tracks: (TrackProgress & { startPositionMs: number })[];
  private current: number | null = null;
  private device: 'cuda' | 'cpu' | null = null;
  private computeType: string | null = null;
  private fallbackReason: string | null = null;
  private transcribeStartedAt: number | null = null;

  constructor(
    inputs: readonly TrackInput[],
    private readonly now: () => number = Date.now,
  ) {
    this.tracks = inputs.map((t) => ({
      audioIndex: t.audioIndex,
      transcriptionId: t.transcriptionId,
      durationMs: null,
      positionMs: t.checkpointMs,
      startPositionMs: t.checkpointMs,
      status: t.completed ? 'completed' : 'pending',
    }));
  }

  private track(audioIndex: number) {
    const t = this.tracks.find((x) => x.audioIndex === audioIndex);
    if (!t) throw new Error(`Piste ${audioIndex} absente du suivi`);
    return t;
  }

  audioProgress(ratio: number) {
    this.stage = 'audio';
    this.audioRatio = Math.max(0, Math.min(1, ratio));
  }

  setDurations(durations: readonly { audioIndex: number; durationMs: number | null }[]) {
    for (const d of durations) {
      const t = this.track(d.audioIndex);
      t.durationMs = d.durationMs;
      if (t.status === 'completed' && d.durationMs !== null) t.positionMs = d.durationMs;
    }
    this.audioRatio = 1;
  }

  modelLoading() {
    this.stage = 'model';
    this.audioRatio = 1;
  }

  setDevice(device: 'cuda' | 'cpu', computeType: string, fallbackReason: string | null) {
    this.device = device;
    this.computeType = computeType;
    if (fallbackReason) this.fallbackReason = fallbackReason;
  }

  startTrack(audioIndex: number) {
    this.stage = 'transcribe';
    if (this.transcribeStartedAt === null) this.transcribeStartedAt = this.now();
    this.current = audioIndex;
    this.track(audioIndex).status = 'running';
  }

  position(audioIndex: number, positionMs: number) {
    const t = this.track(audioIndex);
    const max = t.durationMs ?? positionMs;
    // Jamais de recul (blocs rejoués après un repli CPU) ni de dépassement de la durée.
    t.positionMs = Math.max(t.positionMs, Math.min(positionMs, max));
  }

  completeTrack(audioIndex: number) {
    const t = this.track(audioIndex);
    t.status = 'completed';
    if (t.durationMs !== null) t.positionMs = t.durationMs;
    if (this.current === audioIndex) this.current = null;
  }

  finish() {
    this.stage = 'done';
    this.current = null;
  }

  /** Progression globale (0..1). */
  ratio(): number {
    if (this.stage === 'audio') return AUDIO_STAGE_SHARE * this.audioRatio;
    const total = this.tracks.reduce((s, t) => s + (t.durationMs ?? 0), 0);
    if (total <= 0) return AUDIO_STAGE_SHARE;
    const done = this.tracks.reduce((s, t) => s + Math.min(t.positionMs, t.durationMs ?? 0), 0);
    return AUDIO_STAGE_SHARE + (1 - AUDIO_STAGE_SHARE) * Math.min(1, done / total);
  }

  detail(): TranscriptionProgressDetail {
    const processedAudioMs = this.tracks.reduce(
      (s, t) => s + Math.max(0, t.positionMs - t.startPositionMs),
      0,
    );
    const elapsed = this.transcribeStartedAt === null ? 0 : this.now() - this.transcribeStartedAt;
    const reliable =
      processedAudioMs >= MIN_MEASURED_AUDIO_MS && elapsed >= MIN_MEASURED_ELAPSED_MS;
    const factor = reliable ? processedAudioMs / elapsed : null;
    const known = this.tracks.every((t) => t.durationMs !== null);
    const remainingAudio = this.tracks.reduce(
      (s, t) => s + Math.max(0, (t.durationMs ?? 0) - t.positionMs),
      0,
    );
    return {
      kind: 'transcription',
      stage: this.stage,
      currentAudioIndex: this.current,
      device: this.device,
      computeType: this.computeType,
      fallbackReason: this.fallbackReason,
      fallbackHint: this.fallbackReason
        ? (({ summary, fix }) => ({ summary, fix }))(explainCudaFailure(this.fallbackReason))
        : null,
      tracks: this.tracks.map(({ startPositionMs: _s, ...t }) => ({ ...t })),
      processedAudioMs,
      transcribeElapsedMs: elapsed,
      realtimeFactor: factor === null ? null : Math.round(factor * 10) / 10,
      etaMs:
        factor !== null && known && this.stage === 'transcribe'
          ? Math.round(remainingAudio / factor)
          : null,
      updatedAt: new Date(this.now()).toISOString(),
    };
  }
}
