/**
 * Analyse visuelle (PR D), interface : l'estimation montre les images et les coûts ; l'appel
 * payant ne part QUE si la case de consentement est cochée et si le plafond accepté est entre le
 * coût maximal et le plafond configuré ; le résultat et la dépense sont affichés.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VisionEstimate, VisionRun } from './api';
import { VisionPanel } from './VisionPanel';

const REF = '11111111-1111-4111-8111-111111111111';
const estimate: VisionEstimate = {
  estimateId: '22222222-2222-4222-8222-222222222222',
  referenceId: REF,
  model: 'claude-opus-5-5',
  pricingVersion: '2026-11-23',
  frames: [
    { label: 'F1', atMs: 1500, width: 576, height: 1024, sizeBytes: 40_000 },
    { label: 'F2', atMs: 4500, width: 576, height: 1024, sizeBytes: 41_000 },
  ],
  inputTokens: 3_000,
  maxOutputTokens: 6_000,
  estimateUsd: 0.045,
  maxUsd: 0.14,
  limitUsd: 1,
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  claudeConfigured: true,
};
const done: VisionRun = {
  id: '33333333-3333-4333-8333-333333333333',
  referenceId: REF,
  status: 'succeeded',
  model: 'claude-opus-5-5',
  frames: 2,
  estimateUsd: 0.045,
  acceptedMaxUsd: 0.2,
  costUsd: 0.041,
  values: { 'sous_titres.position': 'bottom_safe', 'sous_titres.enabled': true },
  error: null,
  createdAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
};

let calls: { url: string; method: string; body: unknown }[];
let runs: VisionRun[];

beforeEach(() => {
  calls = [];
  runs = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, method, body });
      const json = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (url.endsWith('/vision/estimate')) return json(estimate);
      if (url.endsWith('/vision') && method === 'POST') {
        runs = [done];
        return json(done, 202);
      }
      if (url.endsWith('/vision')) return json({ runs, totalSpentUsd: runs.length ? 0.041 : 0 });
      return json({ error: { message: 'inattendu' } }, 404);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const paid = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/vision'));

describe('analyse visuelle : accord explicite avant tout appel payant', () => {
  it('estimation : images exactes et coûts affichés, rien de payant', async () => {
    render(<VisionPanel referenceId={REF} disabled={false} catalog={null} />);
    fireEvent.click(screen.getByTestId('vision-estimate'));
    await waitFor(() => expect(screen.getByTestId('vision-estimate-box')).toBeTruthy());
    expect(screen.getAllByRole('img')).toHaveLength(2);
    expect(screen.getByTestId('vision-cost-max').textContent).toBe('0.14 $');
    expect((screen.getByTestId('vision-run') as HTMLButtonElement).disabled).toBe(true);
    expect(paid()).toHaveLength(0);
  });

  it('plafond hors bornes ou case non cochée : bouton inactif ; sinon UN appel avec consentement', async () => {
    render(<VisionPanel referenceId={REF} disabled={false} catalog={null} />);
    fireEvent.click(screen.getByTestId('vision-estimate'));
    await waitFor(() => expect(screen.getByTestId('vision-estimate-box')).toBeTruthy());
    const run = screen.getByTestId('vision-run') as HTMLButtonElement;
    fireEvent.click(screen.getByTestId('vision-consent'));
    fireEvent.change(screen.getByTestId('vision-accept'), { target: { value: '0,05' } });
    expect(run.disabled).toBe(true); // sous le coût maximal
    fireEvent.change(screen.getByTestId('vision-accept'), { target: { value: '5' } });
    expect(run.disabled).toBe(true); // au-delà du plafond configuré
    fireEvent.change(screen.getByTestId('vision-accept'), { target: { value: '0,2' } });
    expect(run.disabled).toBe(false);
    fireEvent.click(run);
    await waitFor(() => expect(paid()).toHaveLength(1));
    expect(paid()[0]!.body).toMatchObject({
      estimateId: estimate.estimateId,
      acceptMaxUsd: 0.2,
      consent: true,
    });
    await waitFor(() => expect(screen.getByTestId('vision-result')).toBeTruthy());
    expect(screen.getByTestId('vision-result').textContent).toContain('0.041 $');
    expect(screen.getByTestId('vision-spent').textContent).toContain('0.041 $');
  });

  it('Claude non configuré : aucun lancement possible', async () => {
    estimate.claudeConfigured = false;
    try {
      render(<VisionPanel referenceId={REF} disabled={false} catalog={null} />);
      fireEvent.click(screen.getByTestId('vision-estimate'));
      await waitFor(() => expect(screen.getByTestId('vision-estimate-box')).toBeTruthy());
      expect(screen.queryByTestId('vision-run')).toBeNull();
      expect(screen.getByText(/ANTHROPIC_API_KEY absente/u)).toBeTruthy();
    } finally {
      estimate.claudeConfigured = true;
    }
  });
});
