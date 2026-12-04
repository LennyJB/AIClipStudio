import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobListItem } from '../api';
import { JobsCenter } from './JobsCenter';

const job = (over: Partial<JobListItem>): JobListItem => ({
  id: 'j',
  type: 'transcribe_recording',
  recordingId: 'rec-1',
  fileName: 'stream.mkv',
  status: 'running',
  progress: 0.4,
  error: null,
  progressDetail: null,
  retryable: true,
  createdAt: '2026-11-29T10:00:00Z',
  startedAt: '2026-11-29T10:00:00Z',
  finishedAt: null,
  ...over,
});

let state: { jobs: JobListItem[]; calls: string[]; down: boolean };

function mockApi() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (state.down) throw new TypeError('Failed to fetch');
      if (init?.method === 'POST') {
        state.calls.push(url);
        return json({ job: job({ id: 'new' }), created: true }, 202);
      }
      const u = new URL(url, 'http://x');
      if (u.pathname === '/api/jobs') {
        const wanted = u.searchParams.get('status')?.split(',');
        return json({
          jobs: state.jobs.filter((j) => !wanted || wanted.includes(j.status)),
          running: { heavy: null, interactive: null, analysis: null },
        });
      }
      return json({ error: { message: 'inattendu' } }, 404);
    }),
  );
}

beforeEach(() => {
  state = { jobs: [], calls: [], down: false };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('JobsCenter', () => {
  it('liste les traitements actifs avec piste, périphérique réel et temps restant', async () => {
    state.jobs = [
      job({
        id: 'a',
        progress: 0.5,
        progressDetail: {
          kind: 'transcription',
          stage: 'transcribe',
          currentAudioIndex: 1,
          device: 'cuda',
          computeType: 'float16',
          fallbackReason: null,
          fallbackHint: null,
          tracks: [],
          processedAudioMs: 600_000,
          transcribeElapsedMs: 10_000,
          realtimeFactor: 60,
          etaMs: 90_000,
          updatedAt: '2026-11-29T10:00:00Z',
        },
      }),
      job({ id: 'b', status: 'queued', type: 'detect_content_types', startedAt: null }),
    ];
    mockApi();
    render(<JobsCenter pollMs={10_000} />);
    const a = await screen.findByTestId('job-a');
    expect(a.textContent).toContain('Transcription');
    expect(a.textContent).toContain('stream.mkv');
    expect(a.textContent).toContain('GPU (CUDA, float16)');
    expect(a.textContent).toContain('piste 2');
    expect(a.textContent).toContain('reste ≈ 1 min 30 s');
    expect(screen.getByTestId('job-b').textContent).toContain('pas encore démarré');
    expect(screen.getByText('2 actif(s) · 0 en échec ou interrompu(s)')).toBeTruthy();
  });

  it('annule un traitement actif et relance un traitement échoué', async () => {
    state.jobs = [
      job({ id: 'run' }),
      job({
        id: 'ko',
        status: 'failed',
        finishedAt: '2026-11-29T10:05:00Z',
        error: { code: 'TRANSCRIPTION_FAILED', message: 'Le worker a échoué\ndétail complet' },
      }),
      job({ id: 'claude', status: 'failed', type: 'run_analysis', retryable: false }),
    ];
    mockApi();
    render(<JobsCenter pollMs={10_000} />);
    fireEvent.click(
      within(await screen.findByTestId('job-run')).getByRole('button', { name: 'Annuler' }),
    );
    await waitFor(() => expect(state.calls).toEqual(['/api/jobs/run/cancel']));

    fireEvent.click(screen.getByRole('tab', { name: 'Échoués et arrêtés' }));
    const ko = await screen.findByTestId('job-ko');
    expect(ko.textContent).toContain('Le worker a échoué');
    fireEvent.click(within(ko).getByRole('button', { name: 'Reprendre' }));
    await waitFor(() => expect(state.calls).toContain('/api/jobs/ko/retry'));
    // L'analyse Claude (payante) ne se relance jamais d'ici.
    expect(within(screen.getByTestId('job-claude')).queryByRole('button')).toBeNull();
  });

  it('serveur local injoignable : message clair, sans plantage', async () => {
    state.down = true;
    mockApi();
    render(<JobsCenter pollMs={10_000} />);
    expect(await screen.findByText(/Serveur local injoignable/)).toBeTruthy();
  });
});
