import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RawExport, type RawExportView } from './RawExport';

const done: RawExportView = {
  jobId: 'job-1',
  status: 'succeeded',
  progress: 1,
  startMs: 28_000,
  endMs: 61_000,
  result: {
    fileName: '2026-12-02_le-plan_abcdef12.mp4',
    sizeBytes: 12 * 1024 * 1024,
    actualStartMs: 26_000,
    durationMs: 35_000,
    width: 1920,
    height: 1080,
  },
  error: null,
  downloadUrl: '/api/raw-exports/job-1/download',
};

let state: { exports: RawExportView[]; posts: unknown[]; jobStatus: string };

beforeEach(() => {
  state = { exports: [], posts: [], jobStatus: 'running' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (url === '/api/proposals/p1/raw-exports') return json({ exports: state.exports });
      if (url === '/api/proposals/p1/raw-export') {
        state.posts.push(JSON.parse(String(init?.body)));
        const running = { ...done, status: 'queued', result: null, downloadUrl: null };
        state.exports = [running as RawExportView];
        return json({ export: running, reused: false }, 202);
      }
      if (url === '/api/jobs/job-1') {
        if (state.jobStatus === 'succeeded') state.exports = [done];
        return json({ job: { id: 'job-1', status: state.jobStatus, progress: 0.5, error: null } });
      }
      return json({ error: { message: 'inattendu' } }, 500);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('RawExport', () => {
  it('lance l’export avec les marges (en ms), suit la progression puis propose le téléchargement', async () => {
    render(<RawExport proposalId="p1" pollMs={10} />);
    fireEvent.change(screen.getByLabelText('Marge avant'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Marge après'), { target: { value: '1.5' } });
    fireEvent.click(screen.getByRole('button', { name: /Exporter le MP4 brut/u }));
    await screen.findByRole('status');
    expect(state.posts).toEqual([{ marginBeforeMs: 2000, marginAfterMs: 1500 }]);
    state.jobStatus = 'succeeded';
    const link = await screen.findByRole('link', { name: /Télécharger/u });
    expect(link.getAttribute('href')).toBe('/api/raw-exports/job-1/download');
    const box = screen.getByTestId('raw-export-p1');
    expect(box.textContent).toContain('1920×1080');
    expect(box.textContent).toContain('commence 2 s plus tôt (image clé)');
  });

  it('marges invalides : refusées sans appel', async () => {
    render(<RawExport proposalId="p1" />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Exporter/u })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Marge avant'), { target: { value: '90' } });
    fireEvent.click(screen.getByRole('button', { name: /Exporter le MP4 brut/u }));
    expect(await screen.findByText(/Marges entre 0 et 60 secondes/u)).toBeTruthy();
    expect(state.posts).toEqual([]);
  });
});
