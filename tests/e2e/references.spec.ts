/**
 * Références vidéo et profils (PR A), avec l'API RÉELLE : import d'une référence montée,
 * analyse locale (FFmpeg), miniature servie, mesures affichées ; puis le profil : apprendre
 * (brouillon), refuser, réapprendre (rien de reproposé), régler à la main et valider. Aucun appel
 * à Claude ; la vidéo n'est jamais copiée. Le serveur e2e n'a pas d'explorateur natif (Linux) :
 * le chemin est saisi, comme hors Windows.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { E2E } from './constants';

const state = () =>
  JSON.parse(readFileSync(process.env.E2E_STATE ?? E2E.stateFile, 'utf8')) as {
    referencePath: string;
  };

/** Aucun appel vers l'extérieur : seules l'interface et son API locale sont contactées. */
function watchExternal(page: Page) {
  const external: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (!['127.0.0.1', 'localhost'].includes(u.hostname)) external.push(r.url());
  });
  return external;
}

test('référence montée : import, analyse locale, miniature et mesures ; profil appris, refusé puis validé', async ({
  page,
}) => {
  const external = watchExternal(page);
  await page.goto('/#/profils');
  await page.getByRole('tab', { name: 'Références vidéo' }).click();
  const library = page.getByTestId('reference-library');
  await expect(library).toBeVisible();
  await expect(library.getByText('Aucune vidéo de référence')).toBeVisible();

  // Import (saisie du chemin : pas d'explorateur natif sur le serveur e2e) pour Valorant.
  await library.getByLabel('Profil des nouvelles références').selectOption('valorant');
  const box = page.getByTestId('style-import');
  await box.getByLabel('Chemin de la vidéo montée').fill(state().referencePath);
  await box.getByRole('button', { name: /Importer et analyser pour « Valorant »/u }).click();

  const card = library.getByTestId('reference-card');
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute('data-status', 'analyzed', { timeout: 60_000 });
  await expect(card.getByTestId('reference-duration')).toHaveText('0:09');
  await expect(card).toContainText('180×320');
  await expect(card).toContainText('Terminée');
  // Miniature réellement servie (image décodée, proportions 9:16).
  const img = card.locator('img');
  await expect(img).toBeVisible();
  const size = await img.evaluate((el: HTMLImageElement) => ({
    w: el.naturalWidth,
    h: el.naturalHeight,
  }));
  expect(size).toEqual({ w: 180, h: 320 });
  await card.getByText('Ce qui a été mesuré').click();
  await expect(card).toContainText('Coupes par minute');
  await expect(card).toContainText('Non mesurable dans une vidéo');

  // Profil Valorant : style inconnu tant que rien n'est appris ; apprendre = brouillon.
  await page.getByRole('tab', { name: 'Profils' }).click();
  await page.getByTestId('profile-valorant').click();
  const summary = page.getByTestId('style-summary');
  await expect(summary).toHaveAttribute('data-state', 'to_learn');
  await page.getByRole('button', { name: 'Apprendre (références et montages)' }).click();
  await expect(summary).toHaveAttribute('data-state', 'draft');
  await expect(summary).toContainText('Appris de : 1 vidéo de référence');
  await expect(summary).toContainText('Coupes par minute');
  await expect(page.getByTestId('profile-valorant')).toContainText('Brouillon à valider');

  // Refuser : rien n'est appliqué, et réapprendre ne repropose pas la même chose.
  await page.getByRole('button', { name: 'Refuser le brouillon' }).click();
  await expect(summary).toHaveAttribute('data-state', 'to_learn');
  await expect(page.getByTestId('profile-valorant')).toContainText('Style inconnu');
  await page.getByRole('button', { name: 'Apprendre (références et montages)' }).click();
  await expect(summary).toHaveAttribute('data-state', 'to_learn');

  // Réglage manuel → brouillon → validation explicite.
  await page.getByLabel('Valeur : Police').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Enregistrer mes réglages (brouillon)' }).click();
  await expect(summary).toHaveAttribute('data-state', 'draft');
  await expect(summary).toContainText('(réglé par vous)');
  await page.getByRole('button', { name: /Valider le brouillon v\d/u }).click();
  await expect(summary).toHaveAttribute('data-state', 'validated');
  await expect(page.getByTestId('profile-valorant')).toContainText(/Validé v\d/u);

  expect(external).toEqual([]);
});

for (const viewport of [
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
]) {
  test(`profils et références sans débordement horizontal à ${viewport.width}×${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto('/#/profils');
    for (const tab of ['Profils', 'Références vidéo']) {
      await page.getByRole('tab', { name: tab }).click();
      await expect(
        page.getByTestId(tab === 'Profils' ? 'style-profile' : 'reference-library'),
      ).toBeVisible();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `${tab} déborde de ${overflow}px`).toBeLessThanOrEqual(0);
    }
  });
}
