import { describe, expect, it } from 'vitest';
import { href, parseRoute, RECORDING_STEPS } from './router';

describe('routes de la coquille', () => {
  it('écrans simples, éditeur et enregistrement', () => {
    expect(parseRoute('')).toEqual({ page: 'dashboard' });
    expect(parseRoute('#/')).toEqual({ page: 'dashboard' });
    expect(parseRoute('#/enregistrements')).toEqual({ page: 'recordings' });
    expect(parseRoute('#/editeur/p_1-x')).toEqual({ page: 'editor', projectId: 'p_1-x' });
    expect(parseRoute('#/enregistrements/r1')).toEqual({
      page: 'recording',
      id: 'r1',
      step: 'apercu',
    });
    expect(parseRoute('#/enregistrements/r1/revue/')).toEqual({
      page: 'recording',
      id: 'r1',
      step: 'revue',
    });
    expect(parseRoute('#/parametres')).toEqual({ page: 'settings' });
    expect(parseRoute('#/bibliotheque')).toEqual({ page: 'library' });
  });

  it('adresse inconnue ou étape inexistante : page introuvable, jamais un autre écran', () => {
    expect(parseRoute('#/enregistrements/r1/inconnue')).toEqual({ page: 'notfound' });
    expect(parseRoute('#/editeur/../x')).toEqual({ page: 'notfound' });
    expect(parseRoute('#/nimporte')).toEqual({ page: 'notfound' });
  });

  it('aller-retour adresse ↔ route pour chaque étape', () => {
    for (const step of RECORDING_STEPS) {
      expect(parseRoute(href.recording('abc', step))).toEqual({
        page: 'recording',
        id: 'abc',
        step,
      });
    }
    expect(parseRoute(href.editor('p1'))).toEqual({ page: 'editor', projectId: 'p1' });
  });
});
