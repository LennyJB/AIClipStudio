import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeAnalysis } from './ClaudeAnalysis';

let posted: unknown[];
let configured: boolean;
/** Dépassement simulé du plafond (0 = aucun). */
let overrun: number;
/** Analyse en pause de relecture (requêtes Opus écrites, rien d'envoyé). */
let paused: boolean;
let approved: unknown[];
/** Avancement calculé par le serveur (null = route indisponible, ancien affichage). */
let progress: Record<string, unknown> | null;
let continued: unknown[];

const partialProgress = (over: Record<string, unknown> = {}) => ({
  phase: 'partial',
  stopReason: 'budget',
  stopMessage: 'Plafond de budget atteint : résultats conservés, candidats restants',
  candidates: { total: 230, fromSignals: 180, fromTriage: 30, fromBoth: 20 },
  triage: { chunksRead: 12, chunksFailed: 0, momentsFlagged: 50, costUsd: 0.4 },
  deep: {
    analyzed: 30,
    refused: 1,
    truncated: 0,
    failed: 0,
    remaining: 199,
    costUsd: 4.55,
    avgCostUsd: 0.15,
  },
  proposals: { total: 12, clips: 7, secondary: 5 },
  budget: {
    initialUsd: 5,
    authorizedUsd: 5,
    spentUsd: 4.95,
    reservedUsd: 0,
    overrunUsd: 0,
    totalCostUsd: 4.95,
    remainingUsd: 0.05,
    maxTotalUsd: 15,
    maxExtraUsd: 10,
    grants: [],
  },
  continuable: true,
  inputsChanged: false,
  ...over,
});

const proposal = (over: Record<string, unknown>) => ({
  id: 'p',
  tier: 'clip',
  title: 'Le plan infaillible',
  explanation: 'Ironie calme après un plan raté.',
  categories: ['humour'],
  relevance: 84,
  reliability: 90,
  reliabilityDetail: { reasons: ['réponses des coéquipiers non transmises'] },
  flags: [],
  srcStartMs: 110_000,
  srcEndMs: 133_800,
  uncertainty: null,
  evidence: [{ kind: 'quote', segmentId: 8, quote: 'j’adore perdre ce round', verified: true }],
  ...over,
});

function mockApi() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (url === '/api/analysis/config') {
        return json({
          mode: 'dry_run_and_claude',
          claudeConfigured: configured,
          models: { triage: 'claude-haiku-5-5', deep: 'claude-opus-5-5' },
          effort: 'high',
          budgetUsd: 5,
          minRelevance: 60,
          minReliability: 60,
        });
      }
      if (url === '/api/recordings/rec-1/analyses' && init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)));
        return json(
          {
            status: 'pending',
            run: { id: 'run-1', mode: 'claude' },
            job: { id: 'job-1', status: 'succeeded', progress: 1, error: null },
          },
          202,
        );
      }
      if (url === '/api/recordings/rec-1/analyses') return json({ runs: [] });
      if (url === '/api/analyses/run-1/approve-review' && init?.method === 'POST') {
        approved.push(JSON.parse(String(init.body)));
        paused = false;
        return json(
          {
            status: 'pending',
            run: { id: 'run-1' },
            job: { id: 'job-2', status: 'succeeded', progress: 1, error: null },
          },
          202,
        );
      }
      if (url === '/api/analyses/run-1/progress') {
        return progress
          ? json({ run: { id: 'run-1' }, progress })
          : json({ error: { message: 'absent' } }, 404);
      }
      if (url === '/api/analyses/run-1/continue' && init?.method === 'POST') {
        continued.push(JSON.parse(String(init.body)));
        return json(
          {
            status: 'pending',
            run: { id: 'run-1' },
            job: { id: 'job-3', status: 'succeeded', progress: 1, error: null },
          },
          202,
        );
      }
      if (url === '/api/analyses/run-1/requests') {
        return json({
          requests: [
            { name: 'reperage-01.json', stage: 'triage', requestHash: 'a', sentToClaude: true },
            { name: 'fenetre-001.json', stage: 'deep', requestHash: 'b', sentToClaude: !paused },
            { name: 'fenetre-002.json', stage: 'deep', requestHash: 'c', sentToClaude: !paused },
          ],
        });
      }
      if (url === '/api/analyses/run-1') {
        return json({
          run: {
            id: 'run-1',
            mode: 'claude',
            status: paused ? 'pending' : overrun ? 'budget_exhausted' : 'completed',
            stage: paused ? 'awaiting_review' : 'done',
            config: paused
              ? { review: { deepRequests: 2, deepMaxUsd: 0.62, remainingUsd: 4.99 } }
              : {},
            budgetUsd: 5,
            spentUsd: overrun ? 5 : 0.42,
            reservedUsd: 0,
            overrunUsd: overrun,
            totalCostUsd: overrun ? 5 + overrun : 0.42,
            windowCount: 3,
            error: null,
            createdAt: '',
          },
          windows: [
            { id: 'w1', status: 'analyzed', origin: 'triage', costUsd: 0.2 },
            { id: 'w2', status: 'analyzed', origin: 'signals', costUsd: 0.2 },
            { id: 'w3', status: 'refused', origin: 'signals', costUsd: 0 },
          ],
        });
      }
      if (url === '/api/analyses/run-1/proposals') {
        return json({
          proposals: [
            proposal({}),
            proposal({
              id: 'q',
              tier: 'secondary',
              title: 'Moment limite',
              relevance: 55,
              reliability: 50,
            }),
          ],
        });
      }
      if (url === '/api/analyses/run-1/calls') {
        return json({
          calls: [],
          costs: {
            realCostUsd: overrun ? 5 + overrun : 0.42,
            budgetUsd: 5,
            overrunUsd: overrun,
            budgetExceeded: overrun > 0,
            aboveReservationCalls: overrun ? 1 : 0,
            aboveReservationUsd: overrun,
            calls: 4,
            reusedCalls: 1,
            unknownCostCalls: 0,
          },
        });
      }
      return json({ error: { message: `inattendu : ${url}` } }, 404);
    }),
  );
}

describe('ClaudeAnalysis', () => {
  beforeEach(() => {
    posted = [];
    configured = true;
    overrun = 0;
    paused = false;
    approved = [];
    progress = null;
    continued = [];
    mockApi();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('sans clé : aucun lancement possible', async () => {
    configured = false;
    render(<ClaudeAnalysis recordingId="rec-1" />);
    expect(await screen.findByText(/ANTHROPIC_API_KEY absente/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Lancer l’analyse/ })).toBeNull();
  });

  it('confirmation du plafond obligatoire, puis clips et moments secondaires séparés', async () => {
    render(<ClaudeAnalysis recordingId="rec-1" pollMs={10} />);
    const button = await screen.findByRole('button', { name: 'Lancer l’analyse avec Claude' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button);
    await waitFor(() => expect(posted).toEqual([{ mode: 'claude', acceptBudgetUsd: 5 }]));
    expect(await screen.findByText('Clips (1)')).toBeTruthy();
    expect(screen.getByText(/Moments secondaires \(1\)/)).toBeTruthy();
    expect(screen.getAllByText(/Pertinence 84\/100 · Fiabilité 90\/100/)).toHaveLength(1);
    expect(screen.getAllByText(/« j’adore perdre ce round »/)).toHaveLength(2); // clip + secondaire
    expect(screen.getByText(/1 refusée\(s\)/)).toBeTruthy();
    expect(screen.getByText(/1 trouvée\(s\) par le repérage global/)).toBeTruthy();
    expect(screen.getByText('0.420 $')).toBeTruthy();
    expect(screen.getByText(/plafond de réservation de/)).toBeTruthy();
    expect(screen.getByText(/pas une garantie absolue sur la facture/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('dépassement : coût réel complet affiché (au-delà du plafond) et alerte visible', async () => {
    overrun = 0.31;
    render(<ClaudeAnalysis recordingId="rec-1" pollMs={10} />);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Lancer l’analyse avec Claude' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Dépassement du plafond/);
    expect(alert.textContent).toMatch(/0\.310 \$/);
    expect(screen.getByText('5.31 $')).toBeTruthy(); // coût réel complet, pas le plafond
  });

  it('pause de relecture : requêtes Opus listées, aucun envoi avant l’accord explicite', async () => {
    paused = true;
    render(<ClaudeAnalysis recordingId="rec-1" pollMs={10} />);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Lancer l’analyse avec Claude' }));
    const section = await screen.findByRole('region', { name: 'Relecture des requêtes Opus' });
    expect(section.textContent).toMatch(/Aucune requête n’a encore été envoyée à Opus/);
    expect(section.textContent).toMatch(/0\.620 \$/);
    expect(screen.getByRole('link', { name: 'fenetre-002.json' }).getAttribute('href')).toBe(
      '/api/analyses/run-1/requests/fenetre-002.json',
    );
    const go = screen.getByRole('button', { name: 'Lancer l’analyse approfondie (Opus)' });
    expect((go as HTMLButtonElement).disabled).toBe(true);
    expect(approved).toEqual([]);
    fireEvent.click(screen.getByRole('checkbox', { name: /J’ai relu ces requêtes/ }));
    fireEvent.click(go);
    await waitFor(() => expect(approved).toEqual([{ acceptBudgetUsd: 5 }]));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Relecture des requêtes Opus' })).toBeNull(),
    );
  });

  const startRun = async () => {
    render(<ClaudeAnalysis recordingId="rec-1" pollMs={10} />);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Lancer l’analyse avec Claude' }));
  };

  it('partiellement analysée : chiffres réels par niveau, raison de l’arrêt', async () => {
    progress = partialProgress();
    await startRun();
    const stats = await screen.findByRole('region', { name: 'Avancement de l’analyse' });
    const text = stats.textContent ?? '';
    expect(text).toMatch(/230 \(180 par les signaux locaux, 30 par le repérage, 20 par les deux\)/);
    expect(text).toMatch(/12 tranche\(s\) lue\(s\), 50 moment\(s\) signalé\(s\)/);
    expect(text).toMatch(/30 analysé\(s\), 1 refusé\(s\)/);
    expect(text).toMatch(/199 \(environ 29\.85 \$ au coût moyen constaté de 0\.150 \$/);
    expect(text).toMatch(/12 \(7 clip\(s\), 5 moment\(s\) secondaire\(s\)\)/);
    expect(text).toMatch(/Plafond de budget atteint/);
    expect(screen.getByText(/^Analyse partiellement analysée/)).toBeTruthy();
    // Aucune note n'est inventée pour un candidat non analysé.
    expect(text).toMatch(/aucune note n’est donnée avant l’analyse par Opus/);
  });

  it('continuer : budget choisi, nouveau plafond total confirmé AVANT tout appel', async () => {
    progress = partialProgress();
    await startRun();
    const panel = await screen.findByRole('region', { name: 'Continuer l’analyse' });
    expect(panel.textContent).toMatch(/199 candidat\(s\) restant\(s\)/);
    const input = screen.getByRole('spinbutton', { name: /Budget supplémentaire/ });
    expect((input as HTMLInputElement).value).toBe('3');
    fireEvent.change(input, { target: { value: '11' } });
    expect(screen.getByText(/Montant invalide/)).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Continuer l’analyse…' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continuer l’analyse…' }));
    const group = screen.getByRole('group', { name: 'Confirmation du budget' });
    expect(group.textContent).toMatch(/Nouveau plafond total : 8\.00 \$/);
    const go = screen.getByRole('button', { name: 'Confirmer et continuer' });
    expect((go as HTMLButtonElement).disabled).toBe(true);
    expect(continued).toEqual([]); // rien n'est envoyé sans confirmation
    fireEvent.click(
      screen.getByRole('checkbox', { name: /Je confirme le plafond total de 8\.00 \$/ }),
    );
    fireEvent.click(go);
    await waitFor(() => expect(continued).toEqual([{ extraBudgetUsd: 3, acceptBudgetUsd: 8 }]));
  });

  it('rien ne reste à analyser : pas de reprise inutile proposée', async () => {
    progress = partialProgress({
      phase: 'done',
      stopReason: null,
      stopMessage: null,
      continuable: false,
      deep: { ...partialProgress().deep, remaining: 0 },
    });
    await startRun();
    expect(await screen.findByText(/il ne reste rien de pertinent à analyser/)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Continuer l’analyse' })).toBeNull();
  });

  it('dépassement réel ou entrées modifiées : reprise refusée avec la raison', async () => {
    progress = partialProgress({ stopReason: 'overrun', continuable: false });
    await startRun();
    expect(await screen.findByText(/dépassement réel du plafond a été constaté/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Continuer l’analyse…' })).toBeNull();
    cleanup();
    progress = partialProgress({ continuable: false, inputsChanged: true });
    await startRun();
    expect(await screen.findByText(/ont changé depuis cette analyse/)).toBeTruthy();
  });
});
