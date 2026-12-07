import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StylePanel, formatValue } from './StylePanel';
import type { FeatureDef, ProfileDetail } from './api';

const features: FeatureDef[] = [
  {
    key: 'rythme.cutsPerMinute',
    group: 'rythme',
    label: 'Coupes par minute',
    type: { kind: 'number', min: 0, max: 240, unit: '/min' },
    measuredBy: ['reference', 'pair', 'editor'],
  },
  {
    key: 'sous_titres.font',
    group: 'sous_titres',
    label: 'Police',
    type: { kind: 'enum', options: ['Montserrat ExtraBold', 'Inter'] },
    measuredBy: ['editor'],
    note: 'Non mesurable dans une vidéo de référence : aucune reconnaissance de texte (OCR).',
  },
  {
    key: 'audio.musicBed',
    group: 'audio',
    label: 'Musique de fond',
    type: { kind: 'enum', options: ['aucune', 'discrete', 'presente'] },
    measuredBy: [],
    note: 'Non mesurable.',
  },
];

const summary = (over = {}) => ({
  id: 'gaming',
  name: 'Gaming',
  contentTypes: ['gaming'],
  gameId: null,
  builtin: true,
  archived: false,
  activeVersion: 1,
  validatedAt: '2026-11-27T10:00:00Z',
  latestVersion: 2,
  draftPending: true,
  references: 1,
  applications: 3,
  ...over,
});

const detail: ProfileDetail = {
  profile: summary(),
  active: {
    version: 1,
    hash: 'a'.repeat(64),
    origin: 'learned',
    evidence: {},
    createdAt: '',
    features: {
      'rythme.cutsPerMinute': { value: 8, origin: 'learned', samples: 2, sources: ['reference'] },
    },
  },
  draft: {
    version: 2,
    hash: 'b'.repeat(64),
    origin: 'learned',
    evidence: {},
    createdAt: '',
    features: {
      'rythme.cutsPerMinute': {
        value: 12,
        origin: 'learned',
        samples: 3,
        sources: ['reference', 'editor'],
      },
      'sous_titres.font': { value: 'Inter', origin: 'manual', samples: 0, sources: [] },
    },
  },
  changes: ['rythme.cutsPerMinute', 'sous_titres.font'],
  versions: [
    { version: 1, origin: 'learned', createdAt: '', validated: true },
    { version: 2, origin: 'learned', createdAt: '', validated: false },
  ],
  references: [],
};

let calls: { url: string; method: string; body: unknown }[];

beforeEach(() => {
  calls = [];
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
      if (url === '/api/style/catalog')
        return json({
          groups: { rythme: 'Rythme', sous_titres: 'Sous-titres', audio: 'Son' },
          features,
        });
      if (url === '/api/games') return json({ games: ['fortnite', 'generic', 'valorant'] });
      if (url === '/api/style-profiles' && method === 'POST') return json(detail, 201);
      if (url === '/api/style-profiles')
        return json({
          profiles: [
            summary(),
            summary({
              id: 'valorant',
              name: 'Valorant',
              gameId: 'valorant',
              activeVersion: null,
              draftPending: false,
              references: 0,
            }),
            summary({ id: 'irl', name: 'IRL' }),
            summary({ id: 'perso', name: 'Perso', builtin: false }),
          ],
        });
      if (url.endsWith('/reject')) return json({ ...detail, draft: null, changes: [] });
      if (url.startsWith('/api/style-profiles/') && method === 'GET') return json(detail);
      if (url.startsWith('/api/style-profiles/')) return json(detail);
      if (url === '/api/style-references' && method === 'GET')
        return json({
          references: [
            { id: 'r1', profileId: 'gaming', status: 'analyzed' },
            { id: 'r2', profileId: 'irl', status: 'analyzed' },
          ],
        });
      if (url === '/api/style-references' && method === 'POST')
        return json({ created: true, reference: { id: 'ref-1', status: 'pending' } }, 201);
      if (url === '/api/style-references/ref-1/analyze')
        return json({ job: { id: 'j' }, reference: { id: 'ref-1', status: 'analyzing' } }, 202);
      return json({ error: { message: `inattendu ${method} ${url}` } }, 500);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('StylePanel', () => {
  it('valeurs validées et brouillon, provenance, changements surlignés, caractéristique non mesurable signalée', async () => {
    render(<StylePanel />);
    const panel = await screen.findByTestId('style-profile');
    expect(panel.textContent).toContain('version validée 1');
    expect(panel.textContent).toContain('brouillon v2 à valider');
    const cuts = await waitFor(() => {
      const r = document.querySelector('[data-feature="rythme.cutsPerMinute"]');
      if (!r) throw new Error('ligne absente');
      return r as HTMLElement;
    });
    expect(cuts.className).toBe('style-changed');
    expect(cuts.textContent).toContain('8 /min');
    expect(cuts.textContent).toContain('12 /min');
    expect(cuts.textContent).toContain('appris (3 obs. · référence, vos montages)');
    const font = document.querySelector('[data-feature="sous_titres.font"]')!;
    expect(font.textContent).toContain('réglé par vous');
    expect(document.querySelector('[data-feature="audio.musicBed"]')!.textContent).toContain(
      '(non mesurable)',
    );
  });

  it('réglage manuel enregistré en brouillon (version de base envoyée) ; validation avec l’empreinte affichée', async () => {
    render(<StylePanel />);
    await screen.findByTestId('style-profile');
    fireEvent.change(await screen.findByLabelText('Valeur : Musique de fond'), {
      target: { value: 'discrete' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retirer Police' }));
    expect(
      (screen.getByRole('button', { name: /Valider le brouillon/u }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Enregistrer mes réglages (brouillon)' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.url).toBe('/api/style-profiles/gaming/draft');
    expect(put.body).toMatchObject({
      baseVersion: 2,
      set: { 'audio.musicBed': 'discrete' },
      clear: ['sous_titres.font'],
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Valider le brouillon v2' }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/validate'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/validate'))!.body).toMatchObject({
      version: 2,
      featuresHash: 'b'.repeat(64),
    });
  });

  it('profils groupés par jeu, par format et personnalisés, avec leur état', async () => {
    render(<StylePanel />);
    const valorant = await screen.findByTestId('profile-valorant');
    expect(valorant.textContent).toContain('Style inconnu');
    expect(screen.getByTestId('profile-gaming').textContent).toContain('Brouillon à valider');
    expect(screen.getByTestId('profile-gaming').getAttribute('aria-pressed')).toBe('true');
    const groups = [...document.querySelectorAll('.profile-group h3')].map((h) => h.textContent);
    expect(groups).toEqual(['Par jeu', 'Par format', 'Personnalisés']);
    fireEvent.click(valorant);
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/style-profiles/valorant')).toBe(true),
    );
  });

  it('résumé lisible : provenance réelle, valeurs réglées par vous, inconnues signalées sans supposition', async () => {
    render(<StylePanel />);
    const s = await screen.findByTestId('style-summary');
    expect(s.dataset.state).toBe('draft');
    expect(s.textContent).toContain('Brouillon v2 à relire');
    expect(s.textContent).toContain('1 réglage manuel');
    expect(s.textContent).toContain('Coupes par minute');
    expect(s.textContent).toContain('12 /min');
    expect(s.textContent).toContain('Inter (réglé par vous)');
    expect(s.textContent).toContain('Inconnu pour l’instant (1)');
    expect(s.textContent).toContain('Musique de fond (non mesurable)');
  });

  it('refuser le brouillon : demande explicite avec la version affichée ; aucun appel sans clic', async () => {
    render(<StylePanel />);
    await screen.findByTestId('style-summary');
    expect(calls.some((c) => c.method !== 'GET')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Refuser le brouillon' }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/reject'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/reject'))).toMatchObject({
      url: '/api/style-profiles/gaming/reject',
      method: 'POST',
      body: { version: 2 },
    });
  });

  it('profil de jeu personnalisé : le jeu est envoyé, les formats sont fixés à Gaming', async () => {
    render(<StylePanel />);
    await screen.findByTestId('style-profile');
    fireEvent.change(screen.getByLabelText('Nom du profil'), { target: { value: 'Ranked' } });
    fireEvent.change(screen.getByLabelText('Jeu du profil'), { target: { value: 'valorant' } });
    expect(screen.queryByText('Formats')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Créer' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/style-profiles' && c.method === 'POST')).toBe(true),
    );
    expect(calls.find((c) => c.url === '/api/style-profiles' && c.method === 'POST')!.body).toEqual(
      { name: 'Ranked', contentTypes: ['gaming'], gameId: 'valorant' },
    );
  });

  it('formatage : pourcentages, durées, oui/non', () => {
    const n = (unit: string): FeatureDef => ({
      key: 'k',
      group: 'g',
      label: 'l',
      type: { kind: 'number', min: 0, max: 1e7, unit },
      measuredBy: [],
    });
    expect(formatValue(n('ratio'), 0.355)).toBe('36 %');
    expect(formatValue(n('ms'), 2500)).toBe('2.5 s');
    expect(formatValue(n('ms'), 400)).toBe('400 ms');
    expect(formatValue(undefined, true)).toBe('oui');
    expect(formatValue(undefined, undefined)).toBe('—');
  });
});
