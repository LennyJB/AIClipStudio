import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VisionModelStatus } from '../api';
import { VisionModelCard } from './VisionModelCard';

const TOTAL = 607_968_381;
const absent: VisionModelStatus = {
  state: 'absent',
  model: {
    id: 'clip-vit-base-patch32',
    name: 'CLIP ViT-B/32 (OpenAI)',
    license: 'MIT',
    source: 'https://huggingface.co/Xenova/clip-vit-base-patch32',
    revision: '6b7c523',
    totalBytes: TOTAL,
  },
  installedAt: null,
  job: null,
  lastError: null,
};

let state: {
  status: VisionModelStatus;
  calls: { url: string; init?: RequestInit }[];
  jobProgress: number;
  jobStatus: string;
};

beforeEach(() => {
  state = { status: absent, calls: [], jobProgress: 0.4, jobStatus: 'running' };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      state.calls.push({ url, ...(init ? { init } : {}) });
      if (url === '/api/vision-model' && !init) return json(state.status);
      if (url === '/api/vision-model/install') {
        state.status = {
          ...absent,
          job: { id: 'job-v', status: 'queued', progress: 0, error: null },
        };
        return json(state.status, 202);
      }
      if (url === '/api/jobs/job-v') {
        if (state.jobStatus === 'succeeded') {
          state.status = { ...absent, state: 'installed', installedAt: '2026-12-04T20:00:00Z' };
        }
        return json({
          job: { id: 'job-v', status: state.jobStatus, progress: state.jobProgress, error: null },
        });
      }
      if (url === '/api/vision-model' && init?.method === 'DELETE') {
        state.status = absent;
        return json(absent);
      }
      return json({ error: { message: `inattendu ${url}` } }, 500);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('reconnaissance d’image : modèle facultatif', () => {
  it('rien n’est téléchargé sans la case cochée ; la taille exacte est envoyée ; progression puis « installée »', async () => {
    const onChange = vi.fn();
    render(<VisionModelCard pollMs={10} onChange={onChange} />);
    const button = await screen.findByTestId('vision-install');
    expect(button.textContent).toContain('608 Mo');
    expect(screen.getByTestId('vision-model').textContent).toMatch(/aucune image n’est envoyée/u);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(state.calls.some((c) => c.url === '/api/vision-model/install')).toBe(false);

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button);
    await screen.findByTestId('vision-progress');
    const post = state.calls.find((c) => c.url === '/api/vision-model/install')!;
    expect(post.init?.method).toBe('POST');
    expect(JSON.parse(String(post.init?.body))).toEqual({ acceptDownloadBytes: TOTAL });
    await waitFor(() => expect(screen.getByTestId('vision-progress').textContent).toMatch(/40 %/u));

    state.jobStatus = 'succeeded';
    state.jobProgress = 1;
    await screen.findByText('Installée');
    await waitFor(() => expect(onChange).toHaveBeenCalled());
  });

  it('suppression après confirmation explicite', async () => {
    state.status = { ...absent, state: 'installed', installedAt: '2026-12-04T20:00:00Z' };
    const onChange = vi.fn();
    render(<VisionModelCard pollMs={10} onChange={onChange} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Supprimer le modèle…' }));
    expect(state.calls.some((c) => c.init?.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByTestId('vision-remove-confirm'));
    await screen.findByTestId('vision-install');
    expect(state.calls.find((c) => c.init?.method === 'DELETE')?.init?.headers).toMatchObject({
      'content-type': 'application/json',
    });
    expect(onChange).toHaveBeenCalled();
  });

  it('dernier échec affiché', async () => {
    state.status = {
      ...absent,
      lastError: 'Fichier text_model.onnx refusé : empreinte différente',
    };
    render(<VisionModelCard pollMs={10} />);
    expect((await screen.findByTestId('vision-error')).textContent).toMatch(/empreinte/u);
  });
});
