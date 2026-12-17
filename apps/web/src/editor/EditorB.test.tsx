/**
 * Éditeur en 4 zones (PR B, jsdom, faux serveur avec le même réducteur) : barre supérieure,
 * onglets du panneau d'outils, inspecteur contextuel, multi-sélection (Ctrl + clic) avec
 * suppression, déplacement et duplication groupés en UN lot, rognage à la tête de lecture (Q),
 * glisser-déposer d'une transition sur un passage, panneaux redimensionnables mémorisés.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyBatch, type ClipProjectV2 } from '@acs/timeline';
import { fixtureV2 } from '../../../../packages/timeline/src/v2/test-fixtures';
import { addEffect, addTextOverlay } from './actions';
import { memoryDrafts } from './drafts';
import { EditorPage } from './EditorPage';
import type { EditorDeps } from './store';
import { FakeEditServer, sha256Hex } from './test/fake-server';
import { TOOL_MIME } from './tools/dnd';

const CTX = { allowedAudioIndexes: [1], allowedCaptionRoles: ['mic'] };

/** Deux passages, un calque texte (1–3 s) et un effet éclair (4 s), créés par les gestes. */
function docWithItems(): ClipProjectV2 {
  const base = fixtureV2();
  const s0 = base.segments[0]!;
  if (s0.kind !== 'source') throw new Error('source attendu');
  let d: ClipProjectV2 = {
    ...base,
    segments: [
      { ...s0, srcEndMs: s0.srcStartMs + 5000 },
      { ...s0, id: 'b', srcStartMs: s0.srcStartMs + 6000, srcEndMs: s0.srcStartMs + 11_000 },
    ],
  };
  let k = 0;
  const id = () => `${String(++k).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const t = addTextOverlay(d, 1000, 'Salut', id);
  (t.ops[0] as unknown as { entity: { id: string } }).entity.id = 'ov1';
  d = applyBatch(d, t.ops).doc;
  const e = addEffect(d, 'flash', 4000, id);
  (e.ops[0] as unknown as { entity: { id: string } }).entity.id = 'fx1';
  d = applyBatch(d, e.ops).doc;
  return d;
}

function mount(doc: ClipProjectV2 = docWithItems()) {
  const server = new FakeEditServer(doc, CTX);
  const deps: Partial<EditorDeps> & { media: boolean } = {
    api: server.api(),
    drafts: memoryDrafts(),
    channel: () => null,
    sha256: sha256Hex,
    setInterval: () => 0,
    clearInterval: () => {},
    media: false,
  };
  render(<EditorPage projectId="p" onClose={() => {}} deps={deps} />);
  return server;
}

const ready = () =>
  waitFor(() => expect(screen.getByTestId('editor-version').textContent).toContain('enregistré'));

beforeEach(() => window.localStorage.clear());
afterEach(cleanup);

describe('éditeur en 4 zones', () => {
  it('barre supérieure, 8 onglets d’outils, inspecteur « Projet » sans sélection', async () => {
    mount();
    await ready();
    expect(screen.getByText('9:16')).toBeTruthy();
    expect(screen.getByTestId('export-menu')).toBeTruthy();
    expect(screen.getByTestId('project-settings')).toBeTruthy();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual([
      '🖼Médias',
      '♪Audio',
      'TTexte',
      '✦Effets',
      '⇄Transitions',
      '◐Filtres',
      '☺Stickers',
      '★Références',
    ]);
    fireEvent.click(screen.getByTestId('tool-tab-transitions'));
    expect(screen.getByTestId('transition-cuts').querySelectorAll('li')).toHaveLength(1);
    // Rien de sélectionné : le panneau du projet (cadrage, zones masquées).
    expect(screen.getByRole('region', { name: 'Projet' })).toBeTruthy();
    // Un élément sélectionné : seul son panneau.
    fireEvent.pointerDown(screen.getByTestId('tl-overlay-ov1'));
    fireEvent.pointerUp(screen.getByTestId('tl-overlay-ov1'));
    expect(screen.queryByRole('region', { name: 'Projet' })).toBeNull();
    expect(screen.getByRole('region', { name: 'Calque' })).toBeTruthy();
  });

  it('multi-sélection (Ctrl + clic) puis Suppr : UNE entrée pour les deux éléments', async () => {
    const server = mount();
    await ready();
    fireEvent.pointerDown(screen.getByTestId('tl-overlay-ov1'));
    fireEvent.pointerUp(screen.getByTestId('tl-overlay-ov1'));
    fireEvent.pointerDown(screen.getByTestId('effect-fx1'), { ctrlKey: true });
    expect(screen.getByTestId('multi-count').textContent).toContain('2 éléments');
    expect(screen.getByTestId('multi-panel')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Delete' });
    await waitFor(() => expect(server.entries).toHaveLength(1));
    expect(server.entries[0]!.ops.map((o) => o.type)).toEqual(['removeEntity', 'removeEntity']);
    expect(server.doc.overlays).toHaveLength(0);
    expect(server.doc.effects).toHaveLength(0);
  });

  it('déplacement groupé au pointeur : UNE entrée, même décalage', async () => {
    const server = mount();
    await ready();
    const tl = document.querySelector('.timeline')!;
    fireEvent.pointerDown(screen.getByTestId('tl-overlay-ov1'), { clientX: 100 });
    fireEvent.pointerUp(tl);
    fireEvent.pointerDown(screen.getByTestId('effect-fx1'), { ctrlKey: true });
    // Zoom par défaut : 60 px par seconde ⇒ 60 px = 1 s.
    fireEvent.pointerDown(screen.getByTestId('tl-overlay-ov1'), { clientX: 100 });
    fireEvent.pointerMove(tl, { clientX: 160 });
    fireEvent.pointerUp(tl, { clientX: 160 });
    await waitFor(() => expect(server.entries).toHaveLength(1));
    expect(server.entries[0]!.summary).toBe('2 éléments déplacé(s)');
    const ov = server.doc.overlays[0]!.timing;
    const fx = server.doc.effects[0]!.timing;
    expect(ov.anchor === 'edit' && fx.anchor === 'edit').toBe(true);
    if (ov.anchor === 'edit' && fx.anchor === 'edit') {
      expect(fx.offsetMs - ov.offsetMs).toBe(3000);
      expect(ov.offsetMs).toBeGreaterThan(1000);
    }
    // Annuler : les deux reviennent d'un coup.
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(server.doc.overlays[0]!.timing).toMatchObject({ offsetMs: 1000 }));
    expect(server.doc.effects[0]!.timing).toMatchObject({ offsetMs: 4000 });
  });

  it('Ctrl+D duplique la sélection ; Q rogne le passage avant la tête de lecture', async () => {
    const server = mount();
    await ready();
    fireEvent.pointerDown(screen.getByTestId('tl-overlay-ov1'));
    fireEvent.pointerUp(screen.getByTestId('tl-overlay-ov1'));
    fireEvent.keyDown(window, { key: 'd', ctrlKey: true });
    await waitFor(() => expect(server.entries).toHaveLength(1));
    expect(server.doc.overlays).toHaveLength(2);
    expect(server.entries[0]!.summary).toContain('dupliqué');
    await ready();
    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => {
      for (let i = 0; i < 30; i++) fireEvent.keyDown(window, { key: 'ArrowRight' });
    });
    const before = server.doc.segments[0]!;
    fireEvent.keyDown(window, { key: 'q' });
    await waitFor(() => expect(server.entries).toHaveLength(2));
    const after = server.doc.segments[0]!;
    if (before.kind === 'source' && after.kind === 'source') {
      expect(after.srcStartMs).toBeGreaterThan(before.srcStartMs);
      expect(after.srcEndMs).toBe(before.srcEndMs);
    }
  });

  it('glisser-déposer : une transition déposée sur un passage', async () => {
    const server = mount();
    await ready();
    const data = new Map<string, string>([
      [TOOL_MIME, JSON.stringify({ type: 'transition', kind: 'slide_left', durMs: 400 })],
    ]);
    const dataTransfer = {
      types: [...data.keys()],
      getData: (k: string) => data.get(k) ?? '',
      dropEffect: 'none',
    };
    const seg = screen.getByTestId('segment-b');
    fireEvent.dragOver(seg, { dataTransfer });
    fireEvent.drop(seg, { dataTransfer, clientX: 400 });
    await waitFor(() => expect(server.entries).toHaveLength(1));
    expect(server.doc.segments[1]).toMatchObject({
      transitionIn: { kind: 'slide_left', durMs: 400 },
    });
    // Un contenu extérieur (fichier, texte) n'est jamais accepté.
    fireEvent.drop(seg, {
      dataTransfer: { types: ['text/plain'], getData: () => 'x', dropEffect: 'none' },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(server.entries).toHaveLength(1);
  });

  it('panneaux redimensionnables au clavier, tailles mémorisées', async () => {
    mount();
    await ready();
    const left = screen.getByTestId('splitter-left');
    const w0 = Number(left.getAttribute('aria-valuenow'));
    fireEvent.keyDown(left, { key: 'ArrowRight' });
    expect(Number(left.getAttribute('aria-valuenow'))).toBe(w0 + 24);
    expect(window.localStorage.getItem('acs.editor.left')).toBe(String(w0 + 24));
    const bottom = screen.getByTestId('splitter-bottom');
    const h0 = Number(bottom.getAttribute('aria-valuenow'));
    fireEvent.keyDown(bottom, { key: 'ArrowUp' });
    expect(Number(bottom.getAttribute('aria-valuenow'))).toBe(h0 + 24);
    fireEvent.keyDown(bottom, { key: 'End' });
    expect(Number(bottom.getAttribute('aria-valuenow'))).toBe(720);
  });
});
