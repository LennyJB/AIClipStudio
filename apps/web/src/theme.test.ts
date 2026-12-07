/**
 * Thème sombre (par défaut) / clair : chaque couleur du thème sombre a sa valeur claire, toutes
 * les variables utilisées par les feuilles de style sont définies, et les boutons principaux
 * gardent un contraste suffisant (texte --on-accent sur fond --accent).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const theme = readFileSync(path.join(SRC, 'ui', 'theme.css'), 'utf8');

const varsIn = (block: string) => new Set([...block.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));

function blocks() {
  const dark = /:root\s*\{([^}]*)\}/.exec(theme)?.[1] ?? '';
  const light = /:root\[data-theme='light'\]\s*\{([^}]*)\}/.exec(theme)?.[1] ?? '';
  return { dark: varsIn(dark), light: varsIn(light) };
}

/** Toutes les feuilles de style de l'interface. */
function allCss(dir = SRC): { f: string; css: string }[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) return allCss(p);
    return name.endsWith('.css')
      ? [{ f: path.relative(SRC, p), css: readFileSync(p, 'utf8') }]
      : [];
  });
}

/** Composantes RVB d'une couleur #rrggbb. */
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const lum = (hex: string) => {
  const [r, g, b] = rgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};
const value = (block: string, name: string) =>
  new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(block)?.[1];

describe('thème sombre / clair', () => {
  it('chaque variable de couleur du thème sombre a une valeur claire', () => {
    const { dark, light } = blocks();
    expect(dark.size).toBeGreaterThan(30);
    const colorVars = [...dark].filter(
      (v) => !/^--(font|radius|t|ease|sidebar-w|topbar-h)/.test(v!) && !v!.startsWith('--t-'),
    );
    const missing = colorVars.filter((v) => !light.has(v) && !/^--shadow/.test(v!));
    expect(missing).toEqual([]);
  });

  it('les variables utilisées sont toutes définies', () => {
    const { dark } = blocks();
    const all = allCss()
      .map((c) => c.css)
      .join('\n');
    // Variables locales déclarées dans une règle (ex. --inspector-w de l'éditeur).
    const local = new Set([...all.matchAll(/^\s*(--[\w-]+)\s*:/gm)].map((m) => m[1]));
    const used = new Set([...all.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
    expect([...used].filter((v) => !dark.has(v) && !local.has(v))).toEqual([]);
  });

  it('boutons principaux lisibles : contraste --on-accent / --accent ≥ 4,5 dans les deux thèmes', () => {
    const dark = /:root\s*\{([^}]*)\}/.exec(theme)![1]!;
    const light = /:root\[data-theme='light'\]\s*\{([^}]*)\}/.exec(theme)![1]!;
    for (const b of [dark, light]) {
      expect(contrast(value(b, '--on-accent')!, value(b, '--accent')!)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('texte principal lisible sur les surfaces (contraste ≥ 7)', () => {
    const dark = /:root\s*\{([^}]*)\}/.exec(theme)![1]!;
    const light = /:root\[data-theme='light'\]\s*\{([^}]*)\}/.exec(theme)![1]!;
    for (const b of [dark, light]) {
      for (const surface of ['--bg', '--card', '--surface-2']) {
        expect(contrast(value(b, '--text')!, value(b, surface)!)).toBeGreaterThanOrEqual(7);
      }
    }
  });

  it('jamais de fond var(--mic) pour un bouton (trop clair en sombre)', () => {
    for (const { f, css } of allCss()) {
      for (const rule of css.matchAll(/\{([^}]*)\}/g)) {
        if (/background:\s*var\(--mic\)/.test(rule[1]!)) {
          expect.fail(`${f} : fond var(--mic) → var(--accent)`);
        }
      }
    }
  });
});
