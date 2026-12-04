import { describe, expect, it } from 'vitest';
import { AUDIO_STAGE_SHARE, MIN_MEASURED_AUDIO_MS, TranscriptionProgressTracker } from './progress';

const MIN = 60_000;

function tracker(now: { t: number }, checkpoints: number[] = [0, 0]) {
  return new TranscriptionProgressTracker(
    checkpoints.map((c, i) => ({
      audioIndex: i + 1,
      transcriptionId: `t${i + 1}`,
      checkpointMs: c,
      completed: false,
    })),
    () => now.t,
  );
}

describe('TranscriptionProgressTracker', () => {
  it('progression : 5 % pour l’audio d’entrée puis la position réelle dans les pistes', () => {
    const now = { t: 0 };
    const tr = tracker(now);
    tr.audioProgress(0.5);
    expect(tr.ratio()).toBeCloseTo(AUDIO_STAGE_SHARE / 2);
    tr.setDurations([
      { audioIndex: 1, durationMs: 60 * MIN },
      { audioIndex: 2, durationMs: 60 * MIN },
    ]);
    tr.modelLoading();
    expect(tr.ratio()).toBeCloseTo(AUDIO_STAGE_SHARE);
    tr.startTrack(1);
    tr.position(1, 30 * MIN);
    expect(tr.ratio()).toBeCloseTo(AUDIO_STAGE_SHARE + (1 - AUDIO_STAGE_SHARE) * 0.25);
    tr.completeTrack(1);
    tr.startTrack(2);
    expect(tr.detail()).toMatchObject({ stage: 'transcribe', currentAudioIndex: 2 });
    expect(tr.detail().tracks.map((t) => t.status)).toEqual(['completed', 'running']);
  });

  it('jamais de recul ni de dépassement de la durée (bloc rejoué après un repli)', () => {
    const now = { t: 0 };
    const tr = tracker(now, [0]);
    tr.setDurations([{ audioIndex: 1, durationMs: 10 * MIN }]);
    tr.startTrack(1);
    tr.position(1, 5 * MIN);
    tr.position(1, 2 * MIN);
    expect(tr.detail().tracks[0]!.positionMs).toBe(5 * MIN);
    tr.position(1, 99 * MIN);
    expect(tr.detail().tracks[0]!.positionMs).toBe(10 * MIN);
  });

  it('vitesse et temps restant seulement quand la mesure est fiable', () => {
    const now = { t: 1_000 };
    const tr = tracker(now, [0]);
    tr.setDurations([{ audioIndex: 1, durationMs: 60 * MIN }]);
    tr.startTrack(1);
    now.t += 2_000;
    tr.position(1, MIN / 2); // trop peu d'audio et de temps : aucune estimation
    expect(tr.detail()).toMatchObject({ realtimeFactor: null, etaMs: null });
    now.t += 58_000; // 60 s écoulées
    tr.position(1, 20 * MIN); // 20 min d'audio en 60 s : 20× le temps réel
    const d = tr.detail();
    expect(d.realtimeFactor).toBe(20);
    expect(d.etaMs).toBe(120_000); // 40 min restantes à 20×
    expect(d.transcribeElapsedMs).toBe(60_000);
    expect(d.processedAudioMs).toBe(20 * MIN);
  });

  it('reprise : l’audio déjà transcrit avant ce traitement ne gonfle pas la vitesse', () => {
    const now = { t: 0 };
    const tr = tracker(now, [40 * MIN]);
    tr.setDurations([{ audioIndex: 1, durationMs: 60 * MIN }]);
    tr.startTrack(1);
    now.t += 30_000;
    tr.position(1, 40 * MIN + MIN_MEASURED_AUDIO_MS * 5);
    const d = tr.detail();
    expect(d.processedAudioMs).toBe(MIN_MEASURED_AUDIO_MS * 5);
    expect(d.realtimeFactor).toBe(10);
    // La progression globale, elle, compte bien ce qui était déjà fait.
    expect(tr.ratio()).toBeGreaterThan(0.7);
  });

  it('périphérique réel et raison exacte du repli, avec son explication', () => {
    const tr = tracker({ t: 0 }, [0]);
    tr.setDevice('cuda', 'float16', null);
    expect(tr.detail()).toMatchObject({ device: 'cuda', fallbackReason: null, fallbackHint: null });
    tr.setDevice('cpu', 'int8', 'RuntimeError: Library cublas64_12.dll is not found');
    const d = tr.detail();
    expect(d).toMatchObject({ device: 'cpu', computeType: 'int8' });
    expect(d.fallbackReason).toContain('cublas64_12.dll');
    expect(d.fallbackHint!.fix).toContain('requirements-gpu.txt');
    // Un bloc suivant sans repli ne fait pas disparaître la raison.
    tr.setDevice('cpu', 'int8', null);
    expect(tr.detail().fallbackReason).toContain('cublas64_12.dll');
  });
});
