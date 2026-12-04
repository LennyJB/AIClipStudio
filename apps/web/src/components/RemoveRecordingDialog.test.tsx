import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type Recording, type RemovalPreview } from '../api';
import { RemoveRecordingDialog } from './RemoveRecordingDialog';

const rec: Recording = {
  id: 'r1',
  fileName: 'stream.mkv',
  durationSec: 3600,
  gameId: 'generic',
  audioTracks: [],
};
const preview = (over: Partial<RemovalPreview> = {}): RemovalPreview => ({
  recordingId: 'r1',
  fileName: 'stream.mkv',
  willDelete: {
    transcriptions: 2,
    analyses: 1,
    proposals: 12,
    clipProjects: 1,
    renders: 0,
    contentDetections: 0,
    derivatives: 3,
    jobs: 4,
  },
  kept: ['la vidéo originale (jamais modifiée ni supprimée)', 'les clips déjà exportés'],
  blockers: [],
  ...over,
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('RemoveRecordingDialog', () => {
  it('explique ce qui sera effacé et conservé ; rien sans confirmation explicite', async () => {
    vi.spyOn(api, 'removalPreview').mockResolvedValue(preview());
    const remove = vi
      .spyOn(api, 'removeRecording')
      .mockResolvedValue({ ...preview(), removedAt: '2026-12-04T10:00:00Z' });
    const onRemoved = vi.fn();
    render(<RemoveRecordingDialog recording={rec} onRemoved={onRemoved} onClose={vi.fn()} />);
    const deleted = await screen.findByTestId('remove-deleted');
    expect(deleted.textContent).toContain('2 transcription(s)');
    expect(deleted.textContent).toContain('12 proposition(s)');
    expect(deleted.textContent).not.toContain('rendu');
    expect(screen.getByTestId('remove-kept').textContent).toContain('vidéo originale');
    const confirm = screen.getByTestId('remove-confirm');
    expect(confirm.textContent).toBe('Retirer « stream.mkv »');
    expect(confirm).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(confirm);
    await waitFor(() => expect(onRemoved).toHaveBeenCalledWith(rec));
    // Confirmation envoyée = nom exact du fichier.
    expect(remove).toHaveBeenCalledWith('r1', 'stream.mkv');
  });

  it('traitement en cours : retrait bloqué, raison affichée, rien n’est interrompu', async () => {
    vi.spyOn(api, 'removalPreview').mockResolvedValue(
      preview({
        blockers: [{ kind: 'job', detail: 'traitement en cours : transcribe_recording' }],
      }),
    );
    const remove = vi.spyOn(api, 'removeRecording');
    render(<RemoveRecordingDialog recording={rec} onRemoved={vi.fn()} onClose={vi.fn()} />);
    expect((await screen.findByTestId('remove-blockers')).textContent).toContain(
      'traitement en cours',
    );
    expect(screen.getByRole('checkbox')).toHaveProperty('disabled', true);
    expect(screen.getByTestId('remove-confirm')).toHaveProperty('disabled', true);
    expect(remove).not.toHaveBeenCalled();
  });

  it('refus du serveur (traitement lancé entre-temps) : message, aperçu relu', async () => {
    const prev = vi
      .spyOn(api, 'removalPreview')
      .mockResolvedValueOnce(preview())
      .mockResolvedValueOnce(
        preview({ blockers: [{ kind: 'render', detail: '1 rendu(s) de clip en cours' }] }),
      );
    vi.spyOn(api, 'removeRecording').mockRejectedValue(
      new ApiError(
        'Retrait impossible pour l’instant : 1 rendu(s) de clip en cours',
        409,
        'CONFLICT',
        null,
      ),
    );
    render(<RemoveRecordingDialog recording={rec} onRemoved={vi.fn()} onClose={vi.fn()} />);
    await screen.findByTestId('remove-deleted');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByTestId('remove-confirm'));
    expect((await screen.findByRole('alert')).textContent).toContain('Retrait impossible');
    await waitFor(() => expect(prev).toHaveBeenCalledTimes(2));
    expect(await screen.findByTestId('remove-blockers')).toBeTruthy();
  });
});
