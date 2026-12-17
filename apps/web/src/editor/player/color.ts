/**
 * Couleur (v3) dans l'aperçu : réglage → matrice de couleur SVG (`feColorMatrix`), appliquée au
 * canvas par `ctx.filter = url(#…)`. Approximation linéaire du filtre de l'export
 * (`eq` puis `colorbalance`, voir `colorFilter` du rendu) :
 *  - luminosité et contraste agissent sur la LUMA seule, comme `eq` (Y' = (Y − ½)·c + ½ + b) ;
 *  - la saturation multiplie la chrominance (R − Y, G − Y, B − Y) ;
 *  - la température ajoute aux rouges et retire aux bleus (k = température × 0,15, sur les ombres
 *    et les tons moyens dans l'export ; décalage constant ici).
 * « Image exacte » (FFmpeg) fait foi.
 */
import type { ColorAdjust } from '@acs/timeline';

/** Coefficients de luma (BT.601, ceux de `eq` sur une source en yuv420p). */
const LUMA = [0.299, 0.587, 0.114] as const;

/** Matrice 4 × 5 (lignes R, G, B, A) au format de `feColorMatrix type="matrix"`. */
export function colorMatrix(c: ColorAdjust): number[] {
  const s = c.saturation;
  const k = c.contrast;
  const offset = 0.5 * (1 - k) + c.brightness;
  const warm = c.temperature * 0.15 * (2 / 3);
  const rows: number[] = [];
  for (let ch = 0; ch < 3; ch++) {
    for (let j = 0; j < 3; j++) rows.push((ch === j ? s : 0) + (k - s) * LUMA[j]!);
    rows.push(0, offset + (ch === 0 ? warm : ch === 2 ? -warm : 0));
  }
  rows.push(0, 0, 0, 1, 0);
  return rows.map((v) => Math.round(v * 1e5) / 1e5);
}

/** Identifiant stable du filtre SVG d'un réglage (une entrée par réglage distinct). */
export function colorFilterId(c: ColorAdjust): string {
  const n = (v: number) =>
    Math.round(v * 1000)
      .toString(36)
      .replace('-', 'm');
  return `acs-color-${n(c.brightness)}_${n(c.contrast)}_${n(c.saturation)}_${n(c.temperature)}`;
}

/** Réglages distincts d'un document (clip et passages). */
export function documentColors(d: {
  color?: ColorAdjust | undefined;
  segments: readonly { kind: string; color?: ColorAdjust | undefined }[];
}): ColorAdjust[] {
  const all = [d.color, ...d.segments.map((s) => (s.kind === 'gap' ? undefined : s.color))];
  const out = new Map<string, ColorAdjust>();
  for (const c of all) if (c) out.set(colorFilterId(c), c);
  return [...out.values()];
}
