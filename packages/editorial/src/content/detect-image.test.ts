/**
 * Détecteur v3 : reconnaissance d'image locale (CLIP). Les probabilités par image sont simulées
 * (aucun modèle) ; on vérifie la RÈGLE : l'image peut désigner un format, sans jamais donner de
 * fausse certitude, et une image peu convaincante ne change rien.
 */
import { describe, expect, it } from 'vitest';
import type { ContentType } from '@acs/shared';
import { seg } from '../analysis/test-helpers';
import type { AnalysisSegment } from '../analysis/types';
import {
  CONTENT_DETECTOR_VERSION,
  CORROBORATED_CAP,
  SINGLE_CORROBORATION_CAP,
  TRANSCRIPT_ONLY_CAP,
  detectContentTypes,
  type ContentDetectionInput,
  type ImageSample,
} from './detect';

const MIN = 60_000;
const NO_WORDS = {
  gaming: { detectionCues: [] },
  just_chatting: { detectionCues: [] },
  reaction: { detectionCues: [] },
  podcast: { detectionCues: [] },
  irl: { detectionCues: [] },
} as unknown as ContentDetectionInput['profiles'];

/** Parole sans aucun mot caractéristique d'un format (le créateur parle seul). */
function plainSpeech(minutes: number): AnalysisSegment[] {
  const out: AnalysisSegment[] = [];
  for (let t = 0; t < minutes * MIN; t += 5000) {
    out.push(seg('creator', t, t + 4000, 'alors bon voilà on continue un peu'));
  }
  return out;
}

/** Une image toutes les 20 s avec les probabilités données. */
function images(minutes: number, probs: Record<string, number>, everyMs = 20_000): ImageSample[] {
  const out: ImageSample[] = [];
  for (let t = 0; t < minutes * MIN; t += everyMs) out.push({ tMs: t, probs });
  return out;
}

function input(minutes: number, image: ImageSample[] | null): ContentDetectionInput {
  return {
    durationMs: minutes * MIN,
    segments: plainSpeech(minutes),
    signals: [],
    profiles: NO_WORDS,
    gameTermsMeaningful: false,
    visual: null,
    image,
  };
}

const GAME = {
  gaming: 0.85,
  just_chatting: 0.05,
  reaction: 0.04,
  podcast: 0.02,
  irl: 0.02,
  none: 0.02,
};

describe('détecteur v3 : reconnaissance d’image', () => {
  it('version du détecteur changée (les détections v2 deviennent obsolètes)', () => {
    expect(CONTENT_DETECTOR_VERSION).toBe('content-v3');
  });

  it('sans mot caractéristique, l’image seule désigne le format, confiance plafonnée à une famille', () => {
    const without = detectContentTypes(input(10, null));
    expect(without.segments.map((s) => s.type)).toEqual(['unknown']);

    const d = detectContentTypes(input(10, images(10, GAME)));
    expect(d.segments).toHaveLength(1);
    const s = d.segments[0]!;
    expect(s.type).toBe('gaming');
    expect(s.basis).toEqual(['image']);
    expect(s.confidence).toBeGreaterThan(0.4);
    expect(s.confidence).toBeLessThanOrEqual(TRANSCRIPT_ONLY_CAP);
  });

  it('chaque format reconnu par l’image seule', () => {
    for (const type of ['gaming', 'just_chatting', 'reaction', 'podcast', 'irl'] as ContentType[]) {
      const probs = {
        gaming: 0.02,
        just_chatting: 0.02,
        reaction: 0.02,
        podcast: 0.02,
        irl: 0.02,
        none: 0.02,
        [type]: 0.9,
      };
      const d = detectContentTypes(input(8, images(8, probs)));
      expect(d.segments.map((s) => s.type)).toEqual([type]);
    }
  });

  it('image peu convaincante (probabilités dispersées) : aucun effet', () => {
    const flat = {
      gaming: 0.2,
      just_chatting: 0.2,
      reaction: 0.2,
      podcast: 0.15,
      irl: 0.15,
      none: 0.1,
    };
    const d = detectContentTypes(input(10, images(10, flat)));
    expect(d.segments.map((s) => s.type)).toEqual(['unknown']);
    expect(d.segments[0]!.basis).toEqual([]);
  });

  it('écran noir ou d’attente (`none`) : aucun format attribué', () => {
    const black = {
      gaming: 0.02,
      just_chatting: 0.02,
      reaction: 0.02,
      podcast: 0.02,
      irl: 0.02,
      none: 0.9,
    };
    const d = detectContentTypes(input(10, images(10, black)));
    expect(d.segments.map((s) => s.type)).toEqual(['unknown']);
  });

  it('trop peu d’images dans un bloc (une par minute) : la reconnaissance ne compte pas', () => {
    const d = detectContentTypes(input(10, images(10, GAME, MIN)));
    expect(d.segments.map((s) => s.type)).toEqual(['unknown']);
  });

  it('changement de format repéré par l’image (jeu puis webcam), temps source conservés', () => {
    const cam = {
      gaming: 0.03,
      just_chatting: 0.88,
      reaction: 0.03,
      podcast: 0.03,
      irl: 0.02,
      none: 0.01,
    };
    const samples = [
      ...images(8, GAME),
      ...images(8, cam).map((s) => ({ ...s, tMs: s.tMs + 8 * MIN })),
    ];
    const d = detectContentTypes(input(16, samples));
    expect(d.segments.map((s) => [s.type, s.startMs, s.endMs])).toEqual([
      ['gaming', 0, 8 * MIN],
      ['just_chatting', 8 * MIN, 16 * MIN],
    ]);
    expect(d.summary.kind).toBe('mixed');
  });

  it('mots, voix ET image d’accord : trois familles, confiance au-delà du plafond de deux', () => {
    const base = input(10, null);
    const words: ContentDetectionInput = {
      ...base,
      profiles: {
        ...NO_WORDS,
        just_chatting: { detectionCues: ['merci pour le sub'] },
      } as unknown as ContentDetectionInput['profiles'],
      segments: base.segments.map((s, i) =>
        i % 3 === 0 ? { ...s, text: 'merci pour le sub les amis' } : s,
      ),
    };
    const cam = {
      gaming: 0.03,
      just_chatting: 0.88,
      reaction: 0.03,
      podcast: 0.03,
      irl: 0.02,
      none: 0.01,
    };
    const wordsOnly = detectContentTypes(words).segments[0]!;
    const both = detectContentTypes({ ...words, image: images(10, cam) }).segments[0]!;
    expect(wordsOnly.type).toBe('just_chatting');
    // Créateur seul : mots + répartition des voix = deux familles.
    expect(wordsOnly.basis).toEqual(['transcription', 'structure_audio']);
    expect(wordsOnly.confidence).toBeLessThanOrEqual(SINGLE_CORROBORATION_CAP);
    expect(both.type).toBe('just_chatting');
    expect(both.basis).toEqual(expect.arrayContaining(['transcription', 'image']));
    expect(both.confidence).toBeGreaterThan(wordsOnly.confidence);
    expect(both.confidence).toBeLessThanOrEqual(CORROBORATED_CAP);
  });
});
