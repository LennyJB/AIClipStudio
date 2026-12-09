/**
 * Analyse arrêtée au plafond puis reprise depuis l'interface (API réelle, faux modèle : aucun
 * appel à Claude). L'état « Partiellement analysée » et les chiffres persistés sont affichés ;
 * « Continuer l'analyse » n'envoie RIEN avant la confirmation du nouveau plafond total, puis la
 * même analyse se termine sans refaire le repérage.
 */
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { E2E } from './constants';

const state = () =>
  JSON.parse(readFileSync(process.env.E2E_STATE ?? E2E.stateFile, 'utf8')) as {
    partialRecordingId: string;
    partialRunId: string;
  };

test('plafond atteint : partiellement analysée, puis « Continuer l’analyse » confirmé', async ({
  page,
}) => {
  const { partialRecordingId: id, partialRunId: runId } = state();
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/') && r.method() !== 'GET') writes.push(`${r.method()} ${r.url()}`);
  });
  await page.goto(`/#/enregistrements/${id}/analyse`);

  const stepper = page.getByRole('navigation', { name: 'Étapes de l’enregistrement' });
  await expect(stepper.getByText('Partiellement analysée')).toBeVisible();

  const stats = page.getByRole('region', { name: 'Avancement de l’analyse' });
  await expect(stats).toContainText('Plafond de budget atteint');
  await expect(stats).toContainText(/Approfondis \(Opus\)\s*0 analysé/);
  await expect(stats).toContainText('aucune note n’est donnée avant l’analyse par Opus');
  const before = await page.request.get(`/api/analyses/${runId}/progress`);
  const p0 = (await before.json()).progress as {
    deep: { remaining: number };
    budget: { spentUsd: number; authorizedUsd: number };
    candidates: { total: number };
  };
  expect(p0.deep.remaining).toBeGreaterThan(0);
  expect(p0.deep.remaining).toBe(p0.candidates.total);
  expect(p0.budget.authorizedUsd).toBe(0.05);

  const panel = page.getByRole('region', { name: 'Continuer l’analyse' });
  await expect(panel).toContainText(`${p0.deep.remaining} candidat(s) restant(s)`);
  await panel.getByRole('spinbutton', { name: /Budget supplémentaire/ }).fill('2');
  await panel.getByRole('button', { name: 'Continuer l’analyse…' }).click();
  const confirm = panel.getByRole('group', { name: 'Confirmation du budget' });
  await expect(confirm).toContainText('Nouveau plafond total : 2.05 $');
  const go = confirm.getByRole('button', { name: 'Confirmer et continuer' });
  await expect(go).toBeDisabled();
  expect(writes).toEqual([]); // rien n'est parti avant la confirmation
  await confirm.getByRole('checkbox').check();
  await go.click();

  await expect(page.getByText(/^Analyse terminée/)).toBeVisible();
  await expect(stats).toContainText(/Approfondis \(Opus\)\s*\d+ analysé/);
  await expect(stats).toContainText('2.05 $ (0.050 $ au départ + 2.00 $)');
  await expect(stepper.getByText('Terminée').first()).toBeVisible();
  expect(writes).toEqual([`POST ${E2E.origin}/api/analyses/${runId}/continue`]);

  const after = (await (await page.request.get(`/api/analyses/${runId}/progress`)).json())
    .progress as {
    phase: string;
    deep: { remaining: number; analyzed: number; refused: number };
    budget: { spentUsd: number; grants: { amountUsd: number; spentAtGrantUsd: number }[] };
    triage: { chunksRead: number };
  };
  expect(after.phase).toBe('done');
  expect(after.deep.remaining).toBe(0);
  expect(after.budget.spentUsd).toBeGreaterThanOrEqual(p0.budget.spentUsd); // jamais remis à zéro
  expect(after.budget.grants).toEqual([
    expect.objectContaining({ amountUsd: 2, spentAtGrantUsd: p0.budget.spentUsd }),
  ]);
  // Plus rien à analyser : aucune reprise inutile n'est proposée.
  await expect(page.getByText(/il ne reste rien de pertinent à analyser/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continuer l’analyse…' })).toHaveCount(0);
});
