/**
 * Éditeur en 4 zones (PR B) de bout en bout : API RÉELLE, interface servie par Vite, Chromium.
 * Exécuté après `editor.spec.ts` (ordre alphabétique, un seul processus) sur le même projet ;
 * chaque test remet le projet dans son état (suppressions annulées ou refaites).
 *
 *  - captures 1280 / 1920 / 2560 : les 4 zones visibles, aucun débordement horizontal ;
 *  - glisser-déposer d'un effet du panneau d'outils vers la timeline : UNE entrée, à l'instant visé ;
 *  - déplacement et rognage d'un effet au pointeur : une entrée par geste ;
 *  - multi-sélection (Ctrl + clic), suppression groupée en UNE entrée, annuler / rétablir.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { E2E } from './constants';

test.describe.configure({ mode: 'serial' });

const state = () =>
  JSON.parse(readFileSync(process.env.E2E_STATE ?? E2E.stateFile, 'utf8')) as {
    projectId: string;
  };

const open = async (page: Page) => {
  await page.goto(`/#/editeur/${state().projectId}`);
  await expect(page.getByTestId('editor-page')).toBeVisible();
  await expect(page.getByTestId('editor-version')).toContainText('enregistré');
};

const version = async (page: Page) =>
  Number(/version (\d+)/u.exec((await page.getByTestId('editor-version').textContent()) ?? '')![1]);

const effectsRow = (page: Page) => page.getByLabel('Piste des effets', { exact: true });

test('4 zones : captures 1280, 1920 et 2560, sans débordement', async ({ page }, info) => {
  for (const [width, height] of [
    [1280, 800],
    [1920, 1080],
    [2560, 1440],
  ] as const) {
    await page.setViewportSize({ width, height });
    await open(page);
    for (const sel of ['.editor-topbar', '.editor-tools', '.editor-center', '.editor-inspector']) {
      await expect(page.locator(sel)).toBeVisible();
    }
    await expect(page.locator('.timeline')).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow, `débordement horizontal à ${width}`).toBeLessThanOrEqual(0);
    // Aperçu au format 9:16, d'une taille utile.
    const c = (await page.getByTestId('editor-canvas').boundingBox())!;
    expect(c.height).toBeGreaterThan(250);
    expect(Math.abs(c.width / c.height - 9 / 16)).toBeLessThan(0.02);
    // Barre du haut : Exporter et Paramètres accessibles.
    await expect(page.getByTestId('export-menu')).toBeVisible();
    await expect(page.getByTestId('project-settings')).toBeVisible();
    await info.attach(`editeur-${width}x${height}.png`, {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
  }
});

test('glisser-déposer, déplacement et rognage d’un effet : une entrée par geste', async ({
  page,
}) => {
  await open(page);
  await page.getByTestId('tool-tab-effets').click();
  const row = effectsRow(page);
  await row.scrollIntoViewIfNeeded();
  const items = row.locator('[data-item^="effect:"]');
  const n = await items.count();
  const v = await version(page);
  // Glisser l'effet du panneau vers la piste des effets (HTML5 glisser-déposer).
  await page
    .getByTestId('add-effect-punch_zoom')
    .dragTo(row, { targetPosition: { x: 200, y: 20 } });
  await expect.poll(() => version(page)).toBe(v + 1);
  await expect(items).toHaveCount(n + 1);
  const ids = await items.evaluateAll((els) => els.map((e) => e.getAttribute('data-item')));
  const before = await row.boundingBox();
  // Le nouvel effet est celui qui commence le plus près du point de dépôt.
  const created = page.locator(`[data-item="${ids.at(-1)}"]`).first();
  let box = (await created.boundingBox())!;
  expect(Math.abs(box.x - (before!.x + 200))).toBeLessThan(40);

  // Déplacement au pointeur : UNE entrée.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) await page.mouse.move(box.x + box.width / 2 + i * 12, box.y + 10);
  await page.mouse.up();
  await expect.poll(() => version(page)).toBe(v + 2);
  await expect.poll(async () => (await created.boundingBox())!.x).toBeGreaterThan(box.x + 40);

  // Rognage du début (à l'intérieur de sa plage visible) : UNE entrée, l'élément raccourcit.
  box = (await created.boundingBox())!;
  const handle = created.locator('.tl-handle.start');
  const h = (await handle.boundingBox())!;
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 5; i++) await page.mouse.move(h.x + h.width / 2 + i * 6, h.y + 10);
  await page.mouse.up();
  await expect.poll(() => version(page)).toBe(v + 3);
  await expect.poll(async () => (await created.boundingBox())!.x).toBeGreaterThan(box.x + 15);
  expect((await created.boundingBox())!.width).toBeLessThan(box.width - 15);

  // Remise en état : l'effet ajouté est supprimé.
  await created.click();
  await page.keyboard.press('Delete');
  await expect.poll(() => version(page)).toBe(v + 4);
  await expect(items).toHaveCount(n);
});

test('multi-sélection : suppression groupée en UNE entrée, annuler puis rétablir', async ({
  page,
}) => {
  await open(page);
  // Deux éléments créés par les outils : un calque texte et un effet.
  await page.getByTestId('tool-tab-texte').click();
  await page.getByTestId('overlay-new').fill('Multi');
  let v = await version(page);
  await page.getByTestId('add-text-overlay').click();
  await expect.poll(() => version(page)).toBe(v + 1);
  await page.getByTestId('tool-tab-effets').click();
  await page.getByTestId('add-effect-punch_zoom').click();
  await expect.poll(() => version(page)).toBe(v + 2);

  const overlay = page.locator('[data-item^="overlay:"]').last();
  const effect = page.locator('[data-item^="effect:"]').last();
  await overlay.scrollIntoViewIfNeeded();
  await overlay.click();
  await effect.click({ modifiers: ['Control'] });
  await expect(page.getByTestId('multi-count')).toContainText('2 éléments');
  const nOverlays = await page.locator('[data-item^="overlay:"]').count();
  const nEffects = await page.locator('[data-item^="effect:"]').count();

  v = await version(page);
  await page.keyboard.press('Delete');
  await expect.poll(() => version(page)).toBe(v + 1);
  await expect(page.locator('[data-item^="overlay:"]')).toHaveCount(nOverlays - 1);
  await expect(page.locator('[data-item^="effect:"]')).toHaveCount(nEffects - 1);
  await expect(page.getByTestId('undo')).toContainText('2 éléments supprimé(s)');

  // Annuler : les deux reviennent d'un coup ; rétablir : les deux repartent.
  await page.keyboard.press('Control+z');
  await expect(page.locator('[data-item^="overlay:"]')).toHaveCount(nOverlays);
  await expect(page.locator('[data-item^="effect:"]')).toHaveCount(nEffects);
  await expect(page.getByTestId('editor-version')).toContainText('enregistré');
  await page.keyboard.press('Control+Shift+z');
  await expect(page.locator('[data-item^="overlay:"]')).toHaveCount(nOverlays - 1);
  await expect(page.locator('[data-item^="effect:"]')).toHaveCount(nEffects - 1);
});
