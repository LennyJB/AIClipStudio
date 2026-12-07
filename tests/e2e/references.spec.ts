/**
 * Références vidéo et profils, avec l'API RÉELLE : vidéo montée choisie dans un VRAI sélecteur
 * de fichiers (`<input type="file">`), téléversée avec progression (copie dans le stockage,
 * original intact), analysée localement (FFmpeg), miniature servie, mesures affichées ; vidéo
 * brute facultative associée plus tard (extrait seulement) puis retirée ; gros fichier envoyé
 * par le navigateur. Puis le profil : apprendre (brouillon), refuser, réapprendre (rien de
 * reproposé), régler à la main et valider. Aucun appel à Claude, aucune vidéo envoyée ailleurs.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { E2E } from './constants';

const state = () =>
  JSON.parse(readFileSync(process.env.E2E_STATE ?? E2E.stateFile, 'utf8')) as {
    referencePath: string;
    rawPath: string;
    bigPath: string;
    storageDir: string;
  };
const sha = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');
const managedFiles = () => {
  const root = path.join(state().storageDir, 'style-references');
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else out.push(path.join(d, e.name));
    }
  };
  walk(root);
  return out;
};

/** Aucun appel vers l'extérieur : seules l'interface et son API locale sont contactées. */
function watchExternal(page: Page) {
  const external: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    // `blob:` : fichier choisi lu LOCALEMENT par le navigateur (durée), jamais envoyé.
    if (u.protocol === 'blob:' || u.protocol === 'data:') return;
    if (!['127.0.0.1', 'localhost'].includes(u.hostname)) external.push(r.url());
  });
  return external;
}

test('référence montée : fichier choisi puis téléversé, analyse locale, miniature et mesures ; profil appris, refusé puis validé', async ({
  page,
}) => {
  const external = watchExternal(page);
  const before = sha(state().referencePath);
  await page.goto('/#/profils');
  await page.getByRole('tab', { name: 'Références vidéo' }).click();
  const library = page.getByTestId('reference-library');
  await expect(library).toBeVisible();
  await expect(library.getByText('Aucune vidéo de référence')).toBeVisible();
  // Plus aucun champ de chemin : seulement le sélecteur de fichiers.
  await expect(library.getByLabel(/Chemin/u)).toHaveCount(0);
  const importButton = library.getByRole('button', { name: 'Importer et analyser' });
  await expect(importButton).toBeDisabled();

  // « Parcourir les fichiers » ouvre l'explorateur de fichiers du système.
  await library.getByLabel('Profil des nouvelles références').selectOption('valorant');
  const chooser = page.waitForEvent('filechooser');
  await library.getByRole('button', { name: 'Parcourir les fichiers' }).click();
  const fc = await chooser;
  expect(fc.isMultiple()).toBe(true);
  await fc.setFiles(state().referencePath);
  await expect(library.getByTestId('reference-imports')).toContainText('reference-montage.mp4');
  await expect(library.getByTestId('reference-selection')).toContainText('1 vidéo(s) prête(s)');
  await importButton.click();
  await expect(library.getByTestId('reference-imports')).toContainText('importée et analysée', {
    timeout: 60_000,
  });

  const card = library.getByTestId('reference-card');
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute('data-status', 'analyzed', { timeout: 60_000 });
  // Copie dans le stockage géré, identique ; l'original n'a pas bougé.
  const copies = managedFiles();
  expect(copies).toHaveLength(1);
  expect(sha(copies[0]!)).toBe(before);
  expect(sha(state().referencePath)).toBe(before);
  await expect(card.getByTestId('reference-raw')).toContainText('Vidéo brute : aucune');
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

test('vidéo brute facultative : extrait associé plus tard, comparé au montage, puis retiré sans toucher la référence', async ({
  page,
}) => {
  const external = watchExternal(page);
  const rawBefore = sha(state().rawPath);
  await page.goto('/#/profils');
  await page.getByRole('tab', { name: 'Références vidéo' }).click();
  const card = page.getByTestId('reference-card').filter({ hasText: 'reference-montage.mp4' });
  await expect(card).toHaveAttribute('data-status', 'analyzed', { timeout: 60_000 });
  await card.getByRole('button', { name: 'Associer une vidéo brute' }).click();
  const dialog = page.getByTestId('raw-dialog');
  const chooser = page.waitForEvent('filechooser');
  await dialog.getByRole('button', { name: 'Parcourir les fichiers' }).click();
  await (await chooser).setFiles(state().rawPath);
  await expect(dialog.getByTestId('raw-file-name')).toContainText('live-brut.mkv');
  await dialog.getByLabel('Début de l’extrait').fill('0:02');
  await dialog.getByLabel('Fin de l’extrait').fill('0:17');
  await page.getByRole('button', { name: 'Associer et analyser' }).click();
  await expect(dialog).toHaveCount(0, { timeout: 60_000 });
  await expect(card.getByTestId('reference-raw')).toContainText(
    'Brute : live-brut.mkv · extrait 0:02 → 0:17',
  );
  await expect(card).toHaveAttribute('data-status', 'analyzed', { timeout: 60_000 });
  await card.getByText('Ce qui a été mesuré').click();
  await expect(card).toContainText(/\d+\/\d+ plans retrouvés dans le brut/u);
  await expect(page.getByTestId('reference-storage')).toContainText('brutes');
  expect(managedFiles()).toHaveLength(2);

  // Retrait de la vidéo brute : la référence montée reste.
  await card.getByRole('button', { name: 'Retirer la vidéo brute' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Retirer la vidéo brute' }).click();
  await expect(card.getByTestId('reference-raw')).toContainText('Vidéo brute : aucune', {
    timeout: 30_000,
  });
  await expect(card).toHaveAttribute('data-status', 'analyzed', { timeout: 60_000 });
  expect(managedFiles()).toHaveLength(1);
  expect(sha(state().rawPath)).toBe(rawBefore);
  expect(external).toEqual([]);
});

test('gros fichier choisi dans le navigateur : envoyé en flux avec progression, copie complète', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const size = statSync(state().bigPath).size;
  await page.goto('/#/profils');
  await page.getByRole('tab', { name: 'Références vidéo' }).click();
  const library = page.getByTestId('reference-library');
  await library.getByLabel('Vidéos de référence montées').setInputFiles(state().bigPath);
  await library.getByRole('button', { name: 'Importer et analyser' }).click();
  // Progression de l'envoi affichée (barre et octets envoyés).
  await expect(library.getByRole('progressbar', { name: /gros-montage\.mp4/u })).toBeVisible();
  await expect(library.getByTestId('reference-imports')).toContainText('importée et analysée', {
    timeout: 150_000,
  });
  const copy = managedFiles().find((f) => statSync(f).size === size);
  expect(copy, 'copie complète du gros fichier').toBeTruthy();
  await expect(
    library.getByTestId('reference-card').filter({ hasText: 'gros-montage.mp4' }),
  ).toContainText(
    size < 1024 ** 3
      ? `${Math.round(size / 1024 / 1024)} Mo`
      : `${(size / 1024 ** 3).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Go`,
  );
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
