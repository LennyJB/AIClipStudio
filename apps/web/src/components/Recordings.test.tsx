/**
 * Étape 8 : import par chemin et état du fichier (API simulée, aucun réseau).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type Recording } from '../api';
import { RecordingHealth, Recordings } from './Recordings';

const rec = (o: Partial<Recording> = {}): Recording => ({
  id: 'r1',
  fileName: 'rediffusion.mp4',
  durationSec: 3600,
  gameId: 'generic',
  container: 'mp4',
  audioTracks: [{ audioIndex: 0, role: 'mix', roleSource: 'single_track', title: null }],
  warnings: [],
  health: { status: 'ok', issues: [] },
  ...o,
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('état d’un enregistrement', () => {
  it('piste unique : « Tout », son mixé jamais séparé, composition à déclarer', () => {
    render(<RecordingHealth recording={rec()} />);
    const el = screen.getByTestId('recording-health');
    expect(el.textContent).toContain('Fichier lisible');
    expect(el.textContent).toContain('Tout');
    expect(el.textContent).toContain('jamais séparé');
  });

  it('fichier tronqué : jamais présenté comme valide, anomalies graves en erreur', () => {
    render(
      <RecordingHealth
        recording={rec({
          warnings: ['truncated', 'video_track_offset'],
          health: { status: 'degraded', issues: ['truncated'] },
        })}
      />,
    );
    const el = screen.getByTestId('recording-health');
    expect(el.textContent).toContain('partiellement exploitable');
    expect(el.textContent).not.toContain('Fichier lisible');
    const items = el.querySelectorAll('li');
    expect(items[0]!.className).toBe('error');
    expect(items[0]!.textContent).toContain('tronqué');
    expect(items[1]!.className).toBe('muted');
  });
});

describe('import par l’explorateur Windows', () => {
  it('aucun champ de chemin : « Importer » ouvre l’explorateur puis importe chaque fichier', async () => {
    vi.spyOn(api, 'recordings').mockResolvedValue({ recordings: [] });
    const pick = vi.spyOn(api, 'pickFiles').mockResolvedValue({
      cancelled: false,
      files: [
        { path: 'D:\\Streams\\a.mkv', fileName: 'a.mkv' },
        { path: 'D:\\Streams\\b.mp4', fileName: 'b.mp4' },
        { path: 'D:\\Streams\\c.mov', fileName: 'c.mov' },
      ],
      rejected: [{ fileName: 'notes.txt', reason: 'format non pris en charge (.txt)' }],
    });
    const imp = vi
      .spyOn(api, 'importRecording')
      .mockResolvedValueOnce({
        recording: rec({ id: 'a', fileName: 'a.mkv', sizeBytes: 3 * 1024 ** 3, container: 'mkv' }),
        created: true,
      })
      .mockResolvedValueOnce({
        recording: rec({
          id: 'b',
          fileName: 'b.mp4',
          health: { status: 'degraded', issues: ['truncated'] },
          warnings: ['truncated'],
        }),
        created: false,
      })
      .mockRejectedValueOnce(new ApiError('Aucune piste audio', 400, 'MEDIA_UNSUPPORTED', null));
    render(<Recordings />);
    await screen.findByTestId('import-button');
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByTestId('import-button'));
    const queue = await screen.findByRole('status', { name: 'Progression de l’import' });
    await waitFor(() => expect(queue.textContent).toContain('3 / 3 fichier(s) · 2 en erreur'));
    expect(pick).toHaveBeenCalledTimes(1);
    // Fichiers importés un par un, avec le chemin renvoyé par l'explorateur (jamais saisi).
    expect(imp.mock.calls.map((c) => c[0])).toEqual([
      { path: 'D:\\Streams\\a.mkv' },
      { path: 'D:\\Streams\\b.mp4' },
      { path: 'D:\\Streams\\c.mov' },
    ]);
    expect(queue.textContent).toContain('Importé');
    expect(queue.textContent).toContain('3,0 Go · 1 h 00 min · MKV · 1 piste(s) audio');
    expect(queue.textContent).toContain('Déjà importé');
    expect(queue.textContent).toContain('partiellement exploitable');
    expect(queue.textContent).toContain('Aucune piste audio');
    expect(queue.textContent).toContain('notes.txt');
    // Les enregistrements importés apparaissent dans la liste.
    expect(screen.getByRole('button', { name: 'a.mkv' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'b.mp4' })).toBeTruthy();
  });

  it('double clic : une seule fenêtre ; annulation : rien n’est importé', async () => {
    vi.spyOn(api, 'recordings').mockResolvedValue({ recordings: [] });
    let close!: (v: Awaited<ReturnType<typeof api.pickFiles>>) => void;
    const pick = vi.spyOn(api, 'pickFiles').mockReturnValue(new Promise((r) => (close = r)));
    const imp = vi.spyOn(api, 'importRecording');
    render(<Recordings />);
    const button = await screen.findByTestId('import-button');
    fireEvent.click(button);
    fireEvent.click(button);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(button.textContent).toContain('Choisissez vos vidéos');
    close({ cancelled: true, files: [], rejected: [] });
    await waitFor(() => expect(button.textContent).toBe('Importer'));
    expect(imp).not.toHaveBeenCalled();
    expect(screen.queryByRole('status', { name: 'Progression de l’import' })).toBeNull();
  });

  it('explorateur indisponible : message clair, sans champ de chemin', async () => {
    vi.spyOn(api, 'recordings').mockResolvedValue({ recordings: [] });
    vi.spyOn(api, 'pickFiles').mockRejectedValue(
      new ApiError(
        'La fenêtre de sélection de fichiers n’est disponible que sous Windows',
        503,
        'TOOL_MISSING',
        null,
      ),
    );
    render(<Recordings />);
    fireEvent.click(await screen.findByTestId('import-button'));
    expect((await screen.findByTestId('import-error')).textContent).toContain('que sous Windows');
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('confirmation des rôles supposés', () => {
  it('rôles « config » : confirmation explicite proposée, envoyée telle quelle ; absente pour une piste unique', async () => {
    const assumed = rec({
      audioTracks: [
        { audioIndex: 0, role: 'mix', roleSource: 'config', title: null },
        { audioIndex: 1, role: 'mic', roleSource: 'config', title: null },
      ],
      warnings: ['track_roles_from_config'],
    });
    const onChange = vi.fn();
    const confirm = vi.spyOn(api, 'confirmTrackRoles').mockResolvedValue({
      recording: {
        ...assumed,
        audioTracks: assumed.audioTracks.map((t) => ({ ...t, roleSource: 'override' })),
      },
    });
    render(<RecordingHealth recording={assumed} onChange={onChange} />);
    expect(screen.getByTestId('confirm-roles').textContent).toContain(
      'ni exportées ni sous-titrées',
    );
    const selects = screen.getByTestId('confirm-roles').querySelectorAll('select');
    fireEvent.change(selects[1]!, { target: { value: 'discord' } });
    fireEvent.click(screen.getByTestId('confirm-roles-submit'));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(confirm).toHaveBeenCalledWith('r1', ['mix', 'discord']);
    cleanup();
    render(<RecordingHealth recording={rec()} onChange={onChange} />);
    expect(screen.queryByTestId('confirm-roles')).toBeNull();
  });
});
