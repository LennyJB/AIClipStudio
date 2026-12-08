/**
 * Coquille de l'interface (refonte) : navigation par étapes avec l'API réelle. Changer d'écran
 * n'envoie aucune requête d'écriture (aucune annulation, aucun appel payant), la barre latérale
 * garde son état, et aucun écran ne déborde horizontalement aux tailles de bureau visées.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { E2E } from './constants';

const state = () =>
  JSON.parse(readFileSync(process.env.E2E_STATE ?? E2E.stateFile, 'utf8')) as {
    projectId: string;
    recordingId: string;
  };

/** Requêtes d'écriture envoyées à l'API pendant le parcours. */
function watchWrites(page: Page) {
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/') && r.method() !== 'GET') writes.push(`${r.method()} ${r.url()}`);
  });
  return writes;
}

test('parcours : liste → enregistrement → étapes, sans aucune requête d’écriture', async ({
  page,
}) => {
  const writes = watchWrites(page);
  await page.goto('/#/enregistrements');
  await expect(page.getByRole('heading', { name: 'Enregistrements', level: 2 })).toBeVisible();
  const table = page.locator('table.recordings-table');
  // Le plus récent en tête ; le second est celui arrêté au plafond (reprise.spec).
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await table.locator('tbody tr').first().locator('.link-button').click();
  await expect(page).toHaveURL(new RegExp(`#/enregistrements/${state().recordingId}$`));

  // 8 étapes avec leur état réel ; l'import est fait.
  const stepper = page.getByRole('navigation', { name: 'Étapes de l’enregistrement' });
  await expect(stepper.locator('li')).toHaveCount(8);
  await expect(page.getByTestId('step-import')).toHaveAttribute('data-state', 'done');

  // Chaque écran d'étape s'ouvre depuis le fil des étapes ou la barre latérale.
  await page.getByTestId('step-transcription').click();
  await expect(page.getByRole('heading', { name: 'Transcription', level: 3 })).toBeVisible();
  await page.getByTestId('nav-analyse').click();
  await expect(
    page.getByRole('heading', { name: 'Préparation locale', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Analyse avec Claude', exact: true }),
  ).toBeVisible();
  await page.getByTestId('nav-revue').click();
  await expect(page.locator('#revue')).toBeVisible();
  await page.getByTestId('nav-montage').click();
  await expect(page.getByRole('heading', { name: 'Montage et export', level: 3 })).toBeVisible();
  await page.getByTestId('nav-dashboard').click();
  await expect(page.getByRole('heading', { name: 'Tableau de bord', level: 2 })).toBeVisible();
  // Le tableau de bord reprend l'enregistrement ouvert.
  await expect(page.getByText('Prochaine étape').first()).toBeVisible();

  expect(writes).toEqual([]);
});

test('barre latérale réductible, état conservé après rechargement', async ({ page }) => {
  await page.goto('/');
  const sidebar = page.getByRole('complementary', { name: 'Navigation principale' });
  await expect(sidebar).not.toHaveClass(/collapsed/);
  await page.getByRole('button', { name: 'Replier la barre latérale' }).click();
  await expect(sidebar).toHaveClass(/collapsed/);
  await page.reload();
  await expect(page.getByRole('complementary', { name: 'Navigation principale' })).toHaveClass(
    /collapsed/,
  );
  await page.getByRole('button', { name: 'Déplier la barre latérale' }).click();
  await expect(sidebar).not.toHaveClass(/collapsed/);
});

for (const size of [
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
  { width: 1280, height: 720 },
]) {
  test(`aucun débordement horizontal à ${size.width}×${size.height}`, async ({ page }) => {
    await page.setViewportSize(size);
    const id = state().recordingId;
    for (const hash of [
      '#/',
      '#/enregistrements',
      `#/enregistrements/${id}`,
      `#/enregistrements/${id}/pistes`,
      `#/enregistrements/${id}/transcription`,
      `#/enregistrements/${id}/analyse`,
      `#/enregistrements/${id}/revue`,
      `#/enregistrements/${id}/montage`,
      '#/profils',
      '#/bibliotheque',
      '#/traitements',
      '#/parametres',
      `#/editeur/${state().projectId}`,
    ]) {
      await page.goto(`/${hash}`);
      await page.waitForTimeout(700);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `débordement sur ${hash}`).toBeLessThanOrEqual(0);
    }
  });
}
