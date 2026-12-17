/**
 * Éditeur (jsdom, faux serveur avec le même réducteur) : réglages v3 de la PR C4. Vitesse,
 * transition d'entrée, couleur du passage et du clip : chaque réglage = UNE entrée du journal,
 * visible dans la timeline (zone de chevauchement, badge de vitesse) ; vidéo en calque :
 * sélection, son coupé, retrait.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClipProjectV2 } from '@acs/timeline';
import { fixtureV2 } from '../../../../packages/timeline/src/v2/test-fixtures';
import { memoryDrafts } from './drafts';
import { EditorPage } from './EditorPage';
import type { EditorDeps } from './store';
import { FakeEditServer, sha256Hex } from './test/fake-server';

const CTX = { allowedAudioIndexes: [1], allowedCaptionRoles: ['mic'] };

function threeSegments(extra: Partial<ClipProjectV2> = {}): ClipProjectV2 {
  const base = fixtureV2();
  const s0 = base.segments[0]!;
  if (s0.kind !== 'source') throw new Error('source attendu');
  return {
    ...base,
    segments: [
      { ...s0, srcEndMs: s0.srcStartMs + 5000 },
      { ...s0, id: 'b', srcStartMs: s0.srcStartMs + 6000, srcEndMs: s0.srcStartMs + 11_000 },
      { ...s0, id: 'c', srcStartMs: s0.srcStartMs + 12_000, srcEndMs: s0.srcEndMs },
    ],
    ...extra,
  };
}

function mount(doc: ClipProjectV2) {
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

const selectSegment = (id: string) => {
  fireEvent.pointerDown(screen.getByTestId(`segment-${id}`));
  fireEvent.pointerUp(screen.getByTestId(`segment-${id}`));
};

afterEach(cleanup);

describe('éditeur v3 : vitesse, transitions, couleur', () => {
  it('vitesse : un bouton = une entrée ; badge dans la timeline', async () => {
    const server = mount(threeSegments());
    await ready();
    selectSegment('b');
    fireEvent.click(screen.getByRole('button', { name: '1,5×' }));
    await waitFor(() => expect(server.entries).toHaveLength(1));
    expect(server.entries[0]!.ops[0]).toMatchObject({
      type: 'setSegmentStyle',
      segmentId: 'b',
      speed: 1.5,
    });
    expect(server.doc.schemaVersion).toBe(3);
    await waitFor(() => expect(screen.getByTestId('speed-b').textContent).toBe('1,5×'));
  });

  it('transition d’entrée : type puis durée ; chevauchement visible ; retrait', async () => {
    const server = mount(threeSegments());
    await ready();
    selectSegment('b');
    fireEvent.change(screen.getByTestId('transition-kind'), { target: { value: 'crossfade' } });
    await waitFor(() => expect(server.entries).toHaveLength(1));
    expect(server.doc.segments[1]).toMatchObject({
      transitionIn: { kind: 'crossfade', durMs: 500 },
    });
    await ready();
    expect(screen.getByTestId('transition-b')).toBeTruthy();
    const dur = screen.getByTestId('transition-duration');
    fireEvent.focus(dur);
    fireEvent.change(dur, { target: { value: '800' } });
    fireEvent.blur(dur);
    await waitFor(() => expect(server.entries).toHaveLength(2));
    expect(server.doc.segments[1]).toMatchObject({ transitionIn: { durMs: 800 } });
    await ready();
    fireEvent.change(screen.getByTestId('transition-kind'), { target: { value: '' } });
    await waitFor(() => expect(server.entries).toHaveLength(3));
    expect(server.doc.segments[1]!).not.toHaveProperty('transitionIn');
    expect(server.doc.schemaVersion).toBe(2);
  });

  it('premier passage : aucune transition proposée', async () => {
    mount(threeSegments());
    await ready();
    selectSegment(fixtureV2().segments[0]!.id);
    expect(screen.queryByTestId('transition-kind')).toBeNull();
    expect(screen.getByTestId('insp-transition').textContent).toContain('Premier passage');
  });

  it('couleur du clip puis couleur propre à un passage (geste au relâchement)', async () => {
    const server = mount(threeSegments());
    await ready();
    fireEvent.click(screen.getByTestId('tool-tab-filtres'));
    const sat = screen.getByTestId('clip-color-saturation');
    fireEvent.change(sat, { target: { value: '1.5' } });
    expect(server.entries).toHaveLength(0); // rien tant que le curseur n'est pas relâché
    fireEvent.pointerUp(sat);
    await waitFor(() => expect(server.entries).toHaveLength(1));
    expect(server.doc.color).toEqual({
      brightness: 0,
      contrast: 1,
      saturation: 1.5,
      temperature: 0,
    });
    await ready();
    selectSegment('c');
    const temp = screen.getByTestId('seg-color-temperature');
    fireEvent.change(temp, { target: { value: '-0.5' } });
    fireEvent.pointerUp(temp);
    await waitFor(() => expect(server.entries).toHaveLength(2));
    // Le passage part de la couleur du clip et la remplace.
    expect(server.doc.segments[2]).toMatchObject({
      color: { saturation: 1.5, temperature: -0.5 },
    });
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Reprendre la couleur du clip' }));
    await waitFor(() => expect(server.entries).toHaveLength(3));
    expect(server.doc.segments[2]!).not.toHaveProperty('color');
  });
});

describe('éditeur v3 : vidéos en calques', () => {
  const asset = 'b'.repeat(64);
  const withVideo = () =>
    threeSegments({
      schemaVersion: 3,
      videos: [
        {
          id: 'vid1',
          assetId: asset,
          timing: { anchor: 'edit', from: 'start', offsetMs: 1000, durMs: 3000 },
          srcInMs: 0,
          frame: { x: 0.1, y: 0.1, w: 0.5, h: 0.3 },
          opacity: 1,
          z: 1,
          gainDb: 0,
          muted: false,
        },
      ],
    });

  it('piste des vidéos : sélection, son coupé, retrait (le média reste dans la bibliothèque)', async () => {
    const server = mount(withVideo());
    await ready();
    fireEvent.pointerDown(screen.getByTestId('tl-video'));
    fireEvent.click(screen.getByTestId('video-muted'));
    await waitFor(() => expect(server.entries).toHaveLength(1));
    expect(server.doc.videos![0]!.muted).toBe(true);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Retirer la vidéo' }));
    await waitFor(() => expect(server.entries).toHaveLength(2));
    expect(server.doc).not.toHaveProperty('videos');
    expect(screen.queryByTestId('tl-video')).toBeNull();
  });
});
