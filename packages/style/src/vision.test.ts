/**
 * Analyse visuelle (PR D) : validation STRICTE de la réponse de Claude (aucun texte libre, images
 * exactes) et agrégation en observation (seulement ce que les images montrent).
 */
import { describe, expect, it } from 'vitest';
import { STYLE_FEATURES } from './catalog';
import { learnFeatures, StyleFeaturesSchema } from './features';
import {
  parseVisionReport,
  VISION_JSON_SCHEMA,
  VisionReportError,
  visionObservation,
  visionSampleTimes,
  type VisionFrame,
} from './vision';

const frame = (label: string, over: Partial<VisionFrame> = {}): VisionFrame => ({
  label,
  captions: {
    visible: true,
    position: 'bottom_safe',
    uppercase: false,
    textColor: '#FFFFFF',
    highlightColor: null,
    lines: 1,
    lineHeight: 0.05,
  },
  facecam: { visible: false, height: 0 },
  layout: 'blurred_fit',
  ...over,
});
const json = (frames: unknown[]) => JSON.stringify({ frames });

describe('réponse de Claude : schéma strict', () => {
  it('réponse valide acceptée', () => {
    const r = parseVisionReport(json([frame('F1'), frame('F2')]), ['F1', 'F2']);
    expect(r.frames).toHaveLength(2);
  });

  it('refusée entière : JSON invalide, champ en trop (texte), valeur hors bornes, couleur mal formée', () => {
    expect(() => parseVisionReport('{', ['F1'])).toThrow(VisionReportError);
    const withText = { ...frame('F1'), captions: { ...frame('F1').captions, text: 'GG Théo' } };
    expect(() => parseVisionReport(json([withText]), ['F1'])).toThrow(/hors schéma/u);
    const tooTall = { ...frame('F1'), facecam: { visible: true, height: 1.5 } };
    expect(() => parseVisionReport(json([tooTall]), ['F1'])).toThrow(VisionReportError);
    const badColor = { ...frame('F1'), captions: { ...frame('F1').captions, textColor: 'white' } };
    expect(() => parseVisionReport(json([badColor]), ['F1'])).toThrow(VisionReportError);
  });

  it('refusée : image manquante, inconnue ou décrite deux fois', () => {
    expect(() => parseVisionReport(json([frame('F1')]), ['F1', 'F2'])).toThrow(/incomplète/u);
    expect(() => parseVisionReport(json([frame('F1'), frame('F9')]), ['F1', 'F2'])).toThrow(
      /incomplète/u,
    );
    expect(() => parseVisionReport(json([frame('F1'), frame('F1')]), ['F1', 'F2'])).toThrow(
      VisionReportError,
    );
  });

  it('schéma envoyé : aucun champ texte libre (seulement étiquette, énumérations, couleurs)', () => {
    const s = JSON.stringify(VISION_JSON_SCHEMA);
    expect(s).not.toMatch(/"text"\s*:/u);
    expect(s).toContain('"additionalProperties":false');
  });
});

describe('observation agrégée', () => {
  it('sous-titres présents : position, casse, couleurs, lignes, taille lues sur les images', () => {
    const o = visionObservation('ref-1', {
      frames: [
        frame('F1', {
          captions: { ...frame('F1').captions, uppercase: true, highlightColor: '#ffd400' },
        }),
        frame('F2', { captions: { ...frame('F2').captions, uppercase: true, lines: 2 } }),
        frame('F3', {
          captions: { ...frame('F3').captions, visible: false, position: 'none' },
        }),
      ],
    });
    expect(o).toMatchObject({ source: 'vision', sourceId: 'ref-1' });
    expect(o.values).toMatchObject({
      'sous_titres.enabled': true,
      'sous_titres.position': 'bottom_safe',
      'sous_titres.uppercase': true,
      'sous_titres.color': '#FFFFFF',
      'sous_titres.highlightColor': '#FFD400',
      'sous_titres.maxLines': 2,
      // 0,05 × 1920 / 1,2 = 80 px.
      'sous_titres.sizePx': 80,
      'cadrage.facecamUsage': 0,
      'cadrage.layoutPreset': 'blurred_fit',
    });
    expect(o.values['cadrage.facecamShare']).toBeUndefined();
  });

  it('sous-titres absents : rien d’inventé sur leur style ; facecam : part et hauteur bornée', () => {
    const none = { ...frame('F1').captions, visible: false, position: 'none' as const };
    const o = visionObservation('ref-2', {
      frames: [
        frame('F1', { captions: none, facecam: { visible: true, height: 0.6 }, layout: 'other' }),
        frame('F2', { captions: none, facecam: { visible: true, height: 0.3 }, layout: 'other' }),
      ],
    });
    expect(o.values['sous_titres.enabled']).toBe(false);
    expect(o.values['sous_titres.position']).toBeUndefined();
    expect(o.values['sous_titres.color']).toBeUndefined();
    expect(o.values['cadrage.facecamUsage']).toBe(1);
    expect(o.values['cadrage.facecamShare']).toBe(0.45); // médiane 0,45, bornée au catalogue
    expect(o.values['cadrage.layoutPreset']).toBeUndefined(); // jamais « other »
  });

  it('apprentissage : seules les caractéristiques que la source « vision » peut mesurer', () => {
    const o = visionObservation('ref-3', { frames: [frame('F1'), frame('F2')] });
    const learned = learnFeatures([{ ...o, values: { ...o.values, 'sous_titres.font': 'Inter' } }]);
    expect(learned['sous_titres.position']).toMatchObject({ sources: ['vision'] });
    expect(learned['sous_titres.font']).toBeUndefined();
    expect(StyleFeaturesSchema.safeParse(learned).success).toBe(true);
    for (const [k, v] of Object.entries(o.values)) {
      expect(
        (STYLE_FEATURES[k as keyof typeof STYLE_FEATURES].measuredBy as readonly string[]).includes(
          'vision',
        ),
        `${k} doit être mesurable par la vision`,
      ).toBe(true);
      void v;
    }
  });

  it('instants échantillonnés : réguliers, loin des bords, nombre borné', () => {
    expect(visionSampleTimes(10_000, 4)).toEqual([1625, 3875, 6125, 8375]);
    expect(visionSampleTimes(10_000, 50)).toHaveLength(12);
    expect(visionSampleTimes(10_000, 1)).toHaveLength(2);
  });
});
