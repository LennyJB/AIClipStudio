import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealthProvider } from '../app/data';
import { ReferenceLibrary } from './ReferenceLibrary';
import type { StyleReference } from './api';

const ref = (over: Partial<StyleReference> = {}): StyleReference => ({
  id: 'r1',
  kind: 'edited',
  label: 'montage-valorant.mp4',
  fileName: 'montage-valorant.mp4',
  rawFileName: null,
  contentType: null,
  profileId: 'valorant',
  status: 'analyzed',
  analysis: {
    observation: { values: { 'rythme.cutsPerMinute': 14, 'format.vertical': true } },
    summary: { durationMs: 31_000, shots: 7 },
    pair: null,
    limits: ['Non mesurable dans une vidéo : sous-titres, facecam, zooms.'],
  },
  error: null,
  durationMs: 31_000,
  width: 1080,
  height: 1920,
  ...over,
});

let calls: { url: string; method: string; body: unknown }[];
let references: StyleReference[];
let picker: boolean;
let picks: Record<string, unknown>;

beforeEach(() => {
  calls = [];
  picker = true;
  references = [
    ref(),
    ref({
      id: 'r2',
      label: 'en-cours.mov',
      status: 'analyzing',
      analysis: null,
      durationMs: null,
      profileId: null,
    }),
    ref({
      id: 'r3',
      label: 'abime.mp4',
      status: 'failed',
      analysis: null,
      error: { code: 'MEDIA_NOT_FOUND', message: 'Fichier de référence introuvable' },
    }),
  ];
  picks = {
    edited: {
      cancelled: false,
      files: [
        { path: 'D:\\a.mp4', fileName: 'a.mp4' },
        { path: 'D:\\b.mov', fileName: 'b.mov' },
      ],
      rejected: [{ fileName: 'c.mkv', reason: 'format non pris en charge (.mkv)' }],
    },
    raw: {
      cancelled: false,
      files: [{ path: 'D:\\brut.mkv', fileName: 'brut.mkv' }],
      rejected: [],
    },
  };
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
      if (url === '/api/health')
        return json({
          status: 'ok',
          version: '1',
          uptimeSeconds: 1,
          database: 'ok',
          claudeConfigured: false,
          filePicker: picker,
        });
      if (url === '/api/style/catalog')
        return json({
          groups: { rythme: 'Rythme' },
          features: [
            {
              key: 'rythme.cutsPerMinute',
              group: 'rythme',
              label: 'Coupes par minute',
              type: { kind: 'number', min: 0, max: 240, unit: '/min' },
              measuredBy: ['reference'],
            },
          ],
        });
      if (url === '/api/style-profiles')
        return json({
          profiles: [
            { id: 'gaming', name: 'Gaming', archived: false },
            { id: 'valorant', name: 'Valorant', archived: false },
          ],
        });
      if (url === '/api/style-references' && method === 'GET') return json({ references });
      if (url === '/api/style-references/pick-files')
        return json(picks[(body as { purpose: string }).purpose]);
      if (url === '/api/style-references' && method === 'POST') {
        const p = (body as { path: string }).path;
        if (p === 'D:\\b.mov')
          return json({ error: { code: 'MEDIA_UNSUPPORTED', message: 'Pas de piste vidéo' } }, 422);
        return json({ created: true, reference: ref({ id: `new-${p}`, status: 'pending' }) }, 201);
      }
      if (url.endsWith('/analyze'))
        return json({ job: { id: 'j' }, reference: ref({ status: 'analyzing' }) }, 202);
      if (url.startsWith('/api/style-references/') && method === 'DELETE')
        return new Response(null, { status: 204 });
      if (url.startsWith('/api/style-references/') && method === 'PATCH')
        return json({ reference: ref() });
      return json({ error: { message: `inattendu ${method} ${url}` } }, 500);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const mount = () =>
  render(
    <HealthProvider>
      <ReferenceLibrary pollMs={60_000} defaultProfileId="valorant" />
    </HealthProvider>,
  );

describe('ReferenceLibrary', () => {
  it('cartes : miniature, durée, nom, état (terminée / en cours / erreur), ce qui a été mesuré', async () => {
    mount();
    const cards = await screen.findAllByTestId('reference-card');
    expect(cards.map((c) => c.dataset.status)).toEqual(['analyzed', 'analyzing', 'failed']);
    const [done, running, failed] = cards as [HTMLElement, HTMLElement, HTMLElement];
    expect(done.querySelector('img')!.getAttribute('src')).toBe(
      '/api/style-references/r1/thumbnail',
    );
    expect(within(done).getByTestId('reference-duration').textContent).toBe('0:31');
    expect(done.textContent).toContain('Terminée');
    expect(done.textContent).toContain('1080×1920');
    expect(done.textContent).toContain('Coupes par minute');
    expect(done.textContent).toContain('14 /min');
    expect(done.textContent).toContain('Non mesurable dans une vidéo');
    expect(within(running).getByTestId('reference-duration').textContent).toBe('—');
    expect(running.textContent).toContain('En cours');
    expect(
      (within(running).getByRole('button', { name: 'Analyser' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(failed.textContent).toContain('Erreur');
    expect(failed.textContent).toContain('Fichier de référence introuvable');
    expect(screen.getByTestId('reference-counts').textContent).toBe(
      '1 terminée(s) · 1 en cours · 1 en erreur',
    );
    // Miniature introuvable : remplacée par une icône, jamais par une fausse image.
    fireEvent.error(done.querySelector('img')!);
    expect(done.querySelector('img')).toBeNull();
    expect(done.querySelector('.ref-thumb-missing')).not.toBeNull();
  });

  it('import multiple par l’explorateur : chaque vidéo importée puis analysée pour le profil choisi ; erreurs par fichier', async () => {
    mount();
    await screen.findAllByTestId('reference-card');
    const button = await screen.findByRole('button', { name: 'Importer des vidéos' });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    const list = await screen.findByTestId('reference-imports');
    await waitFor(() => expect(list.textContent).toContain('ajoutée, analyse lancée'));
    expect(calls.find((c) => c.url.endsWith('pick-files'))!.body).toEqual({ purpose: 'edited' });
    const imports = calls.filter((c) => c.url === '/api/style-references' && c.method === 'POST');
    expect(imports.map((c) => c.body)).toEqual([
      { kind: 'edited', path: 'D:\\a.mp4', profileId: 'valorant' },
      { kind: 'edited', path: 'D:\\b.mov', profileId: 'valorant' },
    ]);
    expect(calls.filter((c) => c.url.endsWith('/analyze'))).toHaveLength(1);
    expect(list.textContent).toContain('Pas de piste vidéo');
    expect(list.textContent).toContain('Ignoré : format non pris en charge (.mkv)');
  });

  it('paire : vidéo montée puis vidéo brute, importées ensemble ; fenêtre annulée : rien n’est importé', async () => {
    mount();
    await screen.findAllByTestId('reference-card');
    const pair = screen.getByRole('button', { name: 'Importer une paire' });
    await waitFor(() => expect((pair as HTMLButtonElement).disabled).toBe(false));
    picks.edited = {
      cancelled: false,
      files: [{ path: 'D:\\montage.mp4', fileName: 'montage.mp4' }],
      rejected: [],
    };
    fireEvent.click(pair);
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/analyze'))).toBe(true));
    expect(calls.filter((c) => c.url.endsWith('pick-files')).map((c) => c.body)).toEqual([
      { purpose: 'edited' },
      { purpose: 'raw' },
    ]);
    expect(
      calls.find((c) => c.url === '/api/style-references' && c.method === 'POST')!.body,
    ).toEqual({
      kind: 'pair',
      path: 'D:\\montage.mp4',
      rawPath: 'D:\\brut.mkv',
      profileId: 'valorant',
    });
    calls = [];
    picks.edited = { cancelled: true, files: [], rejected: [] };
    fireEvent.click(pair);
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('pick-files'))).toBe(true));
    await waitFor(() => expect((pair as HTMLButtonElement).disabled).toBe(false));
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/style-references')).toBe(false);
  });

  it('relancer l’analyse, changer de profil ; retrait seulement après confirmation (fichier jamais supprimé)', async () => {
    mount();
    const [done] = await screen.findAllByTestId('reference-card');
    fireEvent.click(within(done!).getByRole('button', { name: 'Relancer l’analyse' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/style-references/r1/analyze')).toBe(true),
    );
    fireEvent.change(within(done!).getByLabelText('Profil de montage-valorant.mp4'), {
      target: { value: 'gaming' },
    });
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ profileId: 'gaming' });

    await waitFor(() =>
      expect(
        (
          within(done!).getByRole('button', {
            name: 'Retirer montage-valorant.mp4',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(within(done!).getByRole('button', { name: 'Retirer montage-valorant.mp4' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('ni modifié ni supprimé de votre ordinateur');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retirer' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
    expect(calls.find((c) => c.method === 'DELETE')!.url).toBe('/api/style-references/r1');
  });

  it('filtre par profil ; sans explorateur (hors Windows) : saisie d’un chemin, paire comprise', async () => {
    picker = false;
    mount();
    await screen.findAllByTestId('reference-card');
    fireEvent.change(screen.getByLabelText('Filtrer par profil'), { target: { value: 'none' } });
    expect(
      screen.getAllByTestId('reference-card').map((c) => c.getAttribute('aria-label')),
    ).toEqual(['en-cours.mov']);
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Importer des vidéos' }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
    const box = screen.getByTestId('style-import');
    fireEvent.change(within(box).getByLabelText('Type de référence'), {
      target: { value: 'pair' },
    });
    fireEvent.change(within(box).getByLabelText('Chemin de la vidéo montée'), {
      target: { value: 'D:\\m.mp4' },
    });
    const button = within(box).getByRole('button', {
      name: /Importer et analyser/u,
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true); // brut manquant
    fireEvent.change(within(box).getByLabelText('Chemin de la vidéo brute'), {
      target: { value: 'D:\\b.mkv' },
    });
    fireEvent.click(button);
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/analyze'))).toBe(true));
    expect(
      calls.find((c) => c.url === '/api/style-references' && c.method === 'POST')!.body,
    ).toEqual({ kind: 'pair', path: 'D:\\m.mp4', rawPath: 'D:\\b.mkv', profileId: 'valorant' });
  });
});
