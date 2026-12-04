/**
 * Thème clair / sombre : chaque couleur de thème a sa valeur sombre, et les styles des composants
 * passent par ces variables (aucun texte blanc posé sur une couleur claire en mode sombre).
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const styles = readFileSync(path.join(SRC, 'styles.css'), 'utf8');

const varsIn = (block: string) => new Set([...block.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));

function blocks() {
  const light = /:root\s*\{([^}]*)\}/.exec(styles)?.[1] ?? '';
  const dark =
    /@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(styles)?.[1] ?? '';
  return { light: varsIn(light), dark: varsIn(dark) };
}

const componentCss = () =>
  readdirSync(path.join(SRC, 'components'))
    .filter((f) => f.endsWith('.css'))
    .map((f) => ({ f, css: readFileSync(path.join(SRC, 'components', f), 'utf8') }));

describe('thème clair / sombre', () => {
  it('chaque variable de couleur du thème clair a une valeur sombre', () => {
    const { light, dark } = blocks();
    expect(light.size).toBeGreaterThan(10);
    const missing = [...light].filter((v) => !dark.has(v));
    expect(missing).toEqual([]);
  });

  it('les variables utilisées sont toutes définies', () => {
    const { light } = blocks();
    const all = [styles, ...componentCss().map((c) => c.css)].join('\n');
    const used = new Set([...all.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]));
    expect([...used].filter((v) => !light.has(v))).toEqual([]);
  });

  it('boutons principaux : fond --accent et texte --on-accent (jamais --mic, trop clair en sombre)', () => {
    for (const { f, css } of [{ f: 'styles.css', css: styles }, ...componentCss()]) {
      for (const rule of css.matchAll(/\{([^}]*)\}/g)) {
        const body = rule[1]!;
        if (/background:\s*var\(--mic\)/.test(body)) {
          expect.fail(`${f} : fond var(--mic) (illisible en mode sombre) → var(--accent)`);
        }
      }
    }
  });
});
