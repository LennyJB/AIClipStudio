/**
 * États des étapes déduits des réponses de l'API : jamais d'état supposé quand une réponse manque.
 */
import { describe, expect, it } from 'vitest';
import type { ClipListItem, Job, Recording, ReviewList, TrackOverview } from '../api';
import { STEP_STATE_LABELS, computeWorkflow, type WorkflowInputs } from './workflow';

const recording: Recording = {
  id: 'r1',
  fileName: 'live.mkv',
  durationSec: 3600,
  gameId: 'generic',
  audioTracks: [],
  health: { status: 'ok', issues: [] },
};

const track = (o: Partial<TrackOverview> = {}): TrackOverview => ({
  audioIndex: 0,
  role: 'mic',
  roleSource: 'title',
  title: null,
  codec: 'aac',
  channels: 1,
  sampleRate: 48000,
  confirmed: true,
  usedForTranscription: true,
  usedForEditing: true,
  transcription: { id: 't', model: 'large-v3', status: 'completed', completedAt: 'x' },
  needsTranscription: false,
  ...o,
});

const job = (o: Partial<Job>): Job => ({
  id: 'j',
  status: 'running',
  progress: 0.4,
  error: null,
  ...o,
});

const review = (counts: Partial<ReviewList['counts']>): ReviewList => ({
  run: null,
  runs: [],
  items: [],
  counts: {
    to_review: 0,
    accepted: 0,
    rejected: 0,
    already_reviewed: 0,
    merged: 0,
    all: 0,
    ...counts,
  },
});

const clip = (o: Partial<ClipListItem>): ClipListItem => ({
  proposal: { id: 'p', title: 'T', tier: 'clip', srcStartMs: 0, srcEndMs: 30_000 },
  momentId: null,
  inherited: false,
  readOnly: false,
  decision: 'accepted',
  project: null,
  ...o,
});

const base = (o: Partial<WorkflowInputs> = {}): WorkflowInputs => ({
  recording,
  tracks: { tracks: [track()], toTranscribe: [], unconfirmed: [] },
  jobs: [],
  content: null,
  runs: [],
  review: review({}),
  clips: [],
  ...o,
});

const state = (i: WorkflowInputs) =>
  Object.fromEntries(computeWorkflow(i).map((s) => [s.key, s.state]));

describe('parcours d’un enregistrement', () => {
  it('8 étapes, dans l’ordre du parcours', () => {
    expect(computeWorkflow(base()).map((s) => s.label)).toEqual([
      'Importer',
      'Pistes audio',
      'Transcription',
      'Types de contenu',
      'Analyse',
      'Revue',
      'Montage',
      'Export',
    ]);
  });

  it('nouvel import : pistes à confirmer, transcription à faire, la suite bloquée', () => {
    const s = state(
      base({
        tracks: {
          tracks: [track({ confirmed: false, transcription: null })],
          toTranscribe: [0],
          unconfirmed: [0],
        },
        review: review({}),
      }),
    );
    expect(s).toMatchObject({
      import: 'done',
      pistes: 'todo',
      transcription: 'todo',
      contenu: 'blocked',
      analyse: 'blocked',
      revue: 'blocked',
      montage: 'blocked',
      export: 'blocked',
    });
  });

  it('transcription en cours : progression du traitement réel', () => {
    const steps = computeWorkflow(
      base({
        tracks: { tracks: [track({ transcription: null })], toTranscribe: [0], unconfirmed: [] },
        jobs: [job({ type: 'transcribe_recording', progress: 0.25 })],
      }),
    );
    const t = steps.find((x) => x.key === 'transcription')!;
    expect(t.state).toBe('running');
    expect(t.progress).toBe(0.25);
  });

  it('transcription interrompue : en erreur, reprise possible', () => {
    const t = computeWorkflow(
      base({
        tracks: { tracks: [track({ transcription: null })], toTranscribe: [0], unconfirmed: [] },
        jobs: [job({ type: 'transcribe_recording', status: 'interrupted' })],
      }),
    ).find((x) => x.key === 'transcription')!;
    expect(t.state).toBe('error');
    expect(t.detail).toContain('reprise');
  });

  it('analyse : la préparation locale seule ne termine pas l’étape', () => {
    const local = computeWorkflow(base({ runs: [{ mode: 'dry_run', status: 'completed' }] })).find(
      (x) => x.key === 'analyse',
    )!;
    expect(local.state).toBe('todo');
    expect(local.detail).toBe('Préparation locale prête');
    expect(state(base({ runs: [{ mode: 'claude', status: 'completed' }] })).analyse).toBe('done');
    // Une analyse arrêtée par le plafond garde ses résultats : partielle, jamais « en erreur ».
    expect(state(base({ runs: [{ mode: 'claude', status: 'budget_exhausted' }] })).analyse).toBe(
      'partial',
    );
    expect(state(base({ runs: [{ mode: 'claude', status: 'failed' }] })).analyse).toBe('error');
  });

  it('analyse : état calculé par le serveur (partielle, terminée, arrêtée, relecture)', () => {
    const progress = (phase: string, stopReason: string | null = null, remaining = 0) => ({
      phase: phase as 'partial',
      stopReason: stopReason as 'budget' | null,
      deep: {
        analyzed: 30,
        refused: 0,
        truncated: 0,
        failed: 0,
        remaining,
        costUsd: 4.5,
        avgCostUsd: 0.15,
      },
      proposals: { total: 12, clips: 7, secondary: 5 },
    });
    const step = (p: ReturnType<typeof progress>, status = 'budget_exhausted') =>
      computeWorkflow(base({ runs: [{ mode: 'claude', status, progress: p }] })).find(
        (x) => x.key === 'analyse',
      )!;
    const partial = step(progress('partial', 'budget', 199));
    expect(partial.state).toBe('partial');
    expect(STEP_STATE_LABELS[partial.state]).toBe('Partiellement analysée');
    expect(partial.detail).toBe('Plafond atteint · 12 proposition(s) · 199 candidat(s) restant(s)');
    expect(step(progress('done')).state).toBe('done');
    expect(step(progress('stopped', 'cancelled'), 'cancelled').state).toBe('stopped');
    expect(STEP_STATE_LABELS.stopped).toBe('Arrêtée');
    expect(step(progress('error', 'error'), 'failed').state).toBe('error');
    const review = step(progress('awaiting_review'), 'pending');
    expect(review.state).toBe('todo');
    expect(review.detail).toBe('Requêtes Opus à relire');
    // C'est la DERNIÈRE analyse qui compte (une plus ancienne terminée ne masque rien).
    const latest = computeWorkflow(
      base({
        runs: [
          {
            mode: 'claude',
            status: 'budget_exhausted',
            progress: progress('partial', 'budget', 5),
          },
          { mode: 'claude', status: 'completed', progress: progress('done') },
        ],
      }),
    ).find((x) => x.key === 'analyse')!;
    expect(latest.state).toBe('partial');
  });

  it('revue, montage et export suivent les décisions et les rendus réels', () => {
    expect(state(base({ review: review({ all: 3, to_review: 2 }) })).revue).toBe('todo');
    expect(state(base({ review: review({ all: 3, accepted: 1, rejected: 2 }) })).revue).toBe(
      'done',
    );
    expect(state(base({ clips: [clip({})] })).montage).toBe('todo');
    const project = { id: 'cp', currentRevision: 1, lastRender: null };
    const done = state(base({ clips: [clip({ project })] }));
    expect(done.montage).toBe('done');
    expect(done.export).toBe('todo');
    const rendered = state(
      base({
        clips: [
          clip({
            project: { ...project, lastRender: { id: 'x', kind: 'final', status: 'succeeded' } },
          }),
        ],
      }),
    );
    expect(rendered.export).toBe('done');
  });

  it('réponses indisponibles : « à faire » sans détail, jamais un état inventé', () => {
    const steps = computeWorkflow({
      recording,
      tracks: null,
      jobs: null,
      content: null,
      runs: null,
      review: null,
      clips: null,
    });
    for (const k of ['pistes', 'revue', 'montage', 'export']) {
      const s = steps.find((x) => x.key === k)!;
      expect(s.state).toBe('todo');
      expect(s.detail).toBeNull();
    }
  });

  it('fichier abîmé : l’import est signalé en erreur', () => {
    expect(
      state(
        base({
          recording: { ...recording, health: { status: 'degraded', issues: ['truncated'] } },
        }),
      ).import,
    ).toBe('error');
  });
});
