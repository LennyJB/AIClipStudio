/**
 * Coquille : navigation par adresse, étapes indisponibles sans enregistrement, et surtout
 * changer d'écran n'envoie AUCUNE requête d'écriture (aucune annulation, aucun appel payant).
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

const recording = {
  id: 'r1',
  fileName: 'live.mkv',
  durationSec: 3600,
  gameId: 'generic',
  sizeBytes: 1024 ** 3,
  container: 'mkv',
  createdAt: '2026-11-30T10:00:00.000Z',
  audioTracks: [{ audioIndex: 0, role: 'mic', roleSource: 'title', title: null }],
  health: { status: 'ok', issues: [] },
};
const runningJob = {
  id: 'j1',
  type: 'transcribe_recording',
  recordingId: 'r1',
  fileName: 'live.mkv',
  status: 'running',
  progress: 0.4,
  error: null,
  retryable: false,
  createdAt: '2026-11-30T10:00:00.000Z',
  startedAt: '2026-11-30T10:00:01.000Z',
  finishedAt: null,
};

let calls: { url: string; method: string }[] = [];

function stubApi(recordings: unknown[]) {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? 'GET' });
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (url === '/api/health')
        return json({ status: 'ok', version: '1.0.0', database: 'ok', claudeConfigured: false });
      if (url === '/api/recordings') return json({ recordings });
      if (url.startsWith('/api/jobs?')) return json({ jobs: [runningJob], running: {} });
      if (url === '/api/recordings/r1') return json({ recording, jobs: [runningJob] });
      if (url === '/api/recordings/r1/tracks')
        return json({ tracks: [], toTranscribe: [0], unconfirmed: [] });
      return json({ error: { message: 'non simulé', code: 'NOT_FOUND' } }, 404);
    }),
  );
}

beforeEach(() => {
  window.localStorage.clear();
  window.location.hash = '';
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('coquille de l’application', () => {
  it('sans enregistrement ouvert : étapes visiblement indisponibles, aucune fausse page', async () => {
    stubApi([]);
    render(<App />);
    const item = await screen.findByText('Transcription', { selector: '.nav-label' });
    const link = item.closest('.nav-item')!;
    expect(link.tagName).toBe('SPAN');
    expect(link.getAttribute('aria-disabled')).toBe('true');
    expect(await screen.findByText('Importez votre première vidéo')).toBeTruthy();
  });

  it('traitements réels dans la barre supérieure', async () => {
    stubApi([recording]);
    render(<App />);
    expect((await screen.findByTestId('jobs-indicator')).textContent).toContain(
      '1 traitement en cours',
    );
  });

  it('changer d’écran pendant une transcription : aucune requête d’écriture', async () => {
    stubApi([recording]);
    window.location.hash = '#/enregistrements/r1/transcription';
    render(<App />);
    await screen.findByRole('heading', { name: 'live.mkv' });
    // L'enregistrement ouvert devient actif : ses étapes sont accessibles dans la barre latérale.
    await waitFor(() =>
      expect(screen.getByTestId('nav-revue').getAttribute('href')).toBe(
        '#/enregistrements/r1/revue',
      ),
    );
    for (const hash of ['#/bibliotheque', '#/', '#/enregistrements/r1/analyse', '#/parametres']) {
      act(() => {
        window.location.hash = hash;
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    }
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(calls.some((c) => c.url.includes('/cancel'))).toBe(false);
  });

  it('adresse inconnue : page introuvable', async () => {
    stubApi([]);
    window.location.hash = '#/nimporte';
    render(<App />);
    expect(await screen.findAllByText('Page introuvable')).toHaveLength(2); // titre de la barre et message
  });
});
