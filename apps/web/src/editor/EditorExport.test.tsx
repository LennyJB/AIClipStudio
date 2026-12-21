/**
 * Menu « Exporter » de l'éditeur : une fois le rendu terminé, un lien de téléchargement (MP4 et
 * sous-titres) et l'emplacement du fichier sur le disque sont affichés — le rendu est enregistré
 * localement, rien ne se télécharge tout seul.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureV2 } from '../../../../packages/timeline/src/v2/test-fixtures';
import type { RenderRow } from '../api';
import { memoryDrafts } from './drafts';
import { EditorPage } from './EditorPage';
import type { EditorDeps } from './store';
import { FakeEditServer, sha256Hex } from './test/fake-server';

const CTX = { allowedAudioIndexes: [1], allowedCaptionRoles: ['mic'] };

const row: RenderRow = {
  id: 'r1',
  projectId: 'p',
  revision: 1,
  kind: 'final',
  status: 'succeeded',
  srtRelPath: 'exports/2026-12-21_clip_r1/clip.srt',
  outputRelPath: 'exports/2026-12-21_clip_r1/clip.mp4',
  sizeBytes: 17_000_000,
  durationMs: 30_000,
  width: 1080,
  height: 1920,
  warnings: [],
  errorCode: null,
  errorMessage: null,
  createdAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('éditeur : menu Exporter', () => {
  it('rendu terminé : liens de téléchargement et emplacement du fichier', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        return new Response(JSON.stringify({ render: row, created: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const server = new FakeEditServer(fixtureV2(), CTX);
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
    await waitFor(() =>
      expect(screen.getByTestId('editor-version').textContent).toContain('enregistré'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Exporter' }));
    await waitFor(() => expect(screen.getByTestId('render-download')).toBeTruthy());
    expect(calls).toContain('/api/clip-projects/p/renders');
    const links = screen.getByTestId('render-download').querySelectorAll('a');
    expect([...links].map((a) => a.getAttribute('href'))).toEqual([
      '/api/renders/r1/download',
      '/api/renders/r1/subtitles.srt',
    ]);
    expect(links[0]!.hasAttribute('download')).toBe(true);
    expect(screen.getByTestId('render-path').textContent).toContain(
      'storage/exports/2026-12-21_clip_r1/clip.mp4',
    );
  });
});
