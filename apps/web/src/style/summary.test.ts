import { describe, expect, it } from 'vitest';
import type { FeatureDef, ProfileDetail, StyleReference } from './api';
import { formatDuration, referenceFindings, summarizeProfile } from './summary';

const catalog: { groups: Record<string, string>; features: FeatureDef[] } = {
  groups: { rythme: 'Rythme', sous_titres: 'Sous-titres' },
  features: [
    {
      key: 'rythme.cutsPerMinute',
      group: 'rythme',
      label: 'Coupes par minute',
      type: { kind: 'number', min: 0, max: 240, unit: '/min' },
      measuredBy: ['reference', 'editor'],
    },
    {
      key: 'sous_titres.font',
      group: 'sous_titres',
      label: 'Police',
      type: { kind: 'enum', options: ['Inter'] },
      measuredBy: ['editor'],
    },
  ],
};

const empty = (id = 'valorant'): ProfileDetail => ({
  profile: {
    id,
    name: 'Valorant',
    contentTypes: ['gaming'],
    gameId: 'valorant',
    builtin: true,
    archived: false,
    activeVersion: null,
    validatedAt: null,
    latestVersion: null,
    draftPending: false,
    references: 0,
    applications: 0,
  },
  active: null,
  draft: null,
  changes: [],
  versions: [],
  references: [],
});

const analyzedRef = { id: 'r', profileId: 'valorant', status: 'analyzed' } as StyleReference;

describe('résumé du profil', () => {
  it('sans référence analysée ni version : style inconnu, rien de supposé', () => {
    const s = summarizeProfile(empty(), catalog, []);
    expect(s.state).toBe('unknown');
    expect(s.headline).toMatch(/Style inconnu/u);
    expect(s.groups).toEqual([]);
    expect(s.missing.map((m) => m.label)).toEqual(['Coupes par minute', 'Police']);
  });

  it('références analysées mais rien d’appris : invite à apprendre (consentement)', () => {
    const s = summarizeProfile(empty(), catalog, [
      analyzedRef,
      { ...analyzedRef, id: 'x', profileId: 'gaming' },
    ]);
    expect(s.state).toBe('to_learn');
    expect(s.headline).toBe(
      '1 référence analysée : lancez « Apprendre » pour proposer un brouillon à valider.',
    );
  });

  it('version validée : provenance tirée des preuves, valeurs groupées', () => {
    const d = empty();
    d.active = {
      version: 3,
      hash: 'h',
      origin: 'learned',
      createdAt: '',
      evidence: { references: ['a', 'b'], projects: ['p'] },
      features: {
        'rythme.cutsPerMinute': { value: 9, origin: 'learned', samples: 3, sources: ['reference'] },
      },
    };
    const s = summarizeProfile(d, catalog, []);
    expect(s.state).toBe('validated');
    expect(s.provenance).toEqual(['2 vidéos de référence', '1 de vos montages']);
    expect(s.groups).toEqual([
      {
        group: 'rythme',
        label: 'Rythme',
        items: [
          {
            key: 'rythme.cutsPerMinute',
            label: 'Coupes par minute',
            value: '9 /min',
            manual: false,
          },
        ],
      },
    ]);
    expect(s.missing).toEqual([{ key: 'sous_titres.font', label: 'Police', measurable: true }]);
  });

  it('durées et mesures d’une référence (grandeurs connues du catalogue seulement)', () => {
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(61_400)).toBe('1:01');
    const r = {
      analysis: { observation: { values: { 'rythme.cutsPerMinute': 15, inconnu: 3 } } },
    } as unknown as StyleReference;
    expect(referenceFindings(r, catalog)).toEqual([
      { label: 'Coupes par minute', value: '15 /min' },
    ]);
  });
});
