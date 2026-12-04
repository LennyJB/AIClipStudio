import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type Recording, type TrackOverview } from '../api';
import { TracksPanel } from './TracksPanel';

const recording: Recording = {
  id: 'rec-1',
  fileName: 'stream.mkv',
  durationSec: 3600,
  gameId: 'generic',
  audioTracks: [
    { audioIndex: 0, role: 'mix', roleSource: 'title', title: 'Track1' },
    { audioIndex: 1, role: 'mic', roleSource: 'config', title: null },
    { audioIndex: 2, role: 'discord', roleSource: 'config', title: null },
  ],
};

const track = (o: Partial<TrackOverview> & { audioIndex: number }): TrackOverview => ({
  role: 'unknown',
  roleSource: 'default',
  title: null,
  codec: 'aac',
  channels: 2,
  sampleRate: 48000,
  confirmed: false,
  usedForTranscription: false,
  usedForEditing: false,
  transcription: null,
  needsTranscription: false,
  ...o,
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TracksPanel', () => {
  it('provenance de chaque rôle ; « Tout » jamais assimilé ; confirmation explicite', async () => {
    const tracks = [
      track({ audioIndex: 0, role: 'mix', roleSource: 'title', title: 'Track1' }),
      track({
        audioIndex: 1,
        role: 'mic',
        roleSource: 'config',
        usedForTranscription: true,
        transcription: { id: 't1', model: 'large-v3-turbo', status: 'completed', completedAt: 'x' },
      }),
      track({ audioIndex: 2, role: 'discord', roleSource: 'config', usedForTranscription: true }),
    ];
    vi.spyOn(api, 'tracks').mockResolvedValue({
      tracks,
      toTranscribe: [2],
      unconfirmed: [0, 1, 2],
    });
    const confirm = vi.spyOn(api, 'confirmTrackRoles').mockResolvedValue({ recording });
    const onChange = vi.fn();
    render(<TracksPanel recording={recording} onRecordingChange={onChange} />);

    const t0 = await screen.findByTestId('track-0');
    expect(t0.textContent).toContain('déduit du nom de la piste « Track1 » — à vérifier');
    expect(t0.textContent).toContain('jamais traitée comme Micro, Jeu ou Discord');
    expect(screen.getByTestId('track-1').textContent).toContain('supposé d’après l’ordre');
    expect(screen.getByTestId('track-1').textContent).toContain('Transcrite (large-v3-turbo)');
    expect(screen.getByTestId('track-2').textContent).toContain('Non transcrite');
    const warn = screen.getByTestId('tracks-unconfirmed').textContent!;
    expect(warn).toContain('3 piste(s) au rôle non confirmé');
    expect(warn).toContain('ni exportées ni sous-titrées');
    expect(warn).toContain('la corriger ne la perd pas');

    // Correction : la piste 3 était en fait le jeu.
    fireEvent.change(screen.getByLabelText('Rôle de la piste 3'), { target: { value: 'game' } });
    expect(screen.getByTestId('track-2').textContent).toContain('voix des joueurs en jeu');
    // Rôles modifiés et non enregistrés : l'indication des pistes à transcrire disparaît.
    expect(screen.queryByTestId('tracks-to-transcribe')).toBeNull();
    fireEvent.click(screen.getByTestId('tracks-confirm'));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith('rec-1', ['mix', 'mic', 'game']));
    expect(onChange).toHaveBeenCalledWith(recording);
  });

  it('signale les pistes de voix à transcrire, sans lancer de transcription', async () => {
    vi.spyOn(api, 'tracks').mockResolvedValue({
      tracks: [
        track({
          audioIndex: 0,
          role: 'mic',
          roleSource: 'override',
          confirmed: true,
          usedForTranscription: true,
          needsTranscription: true,
        }),
      ],
      toTranscribe: [0],
      unconfirmed: [],
    });
    const start = vi.spyOn(api, 'startTranscription');
    render(<TracksPanel recording={recording} onRecordingChange={vi.fn()} />);
    const info = await screen.findByTestId('tracks-to-transcribe');
    expect(info.textContent).toContain('Micro (piste 1)');
    expect(info.textContent).toContain('depuis « Transcription »');
    // Aucun bouton de transcription dans ce panneau : un seul endroit pour la lancer.
    expect(screen.queryByRole('button', { name: /Transcrire/ })).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it('écoute d’une piste : extraction attendue puis lecteur local', async () => {
    vi.spyOn(api, 'tracks').mockResolvedValue({
      tracks: [track({ audioIndex: 1, role: 'discord' })],
      toTranscribe: [],
      unconfirmed: [1],
    });
    const prepare = vi
      .spyOn(api, 'prepareTrackPreview')
      .mockResolvedValueOnce({ status: 'pending', job: null, startMs: 600_000, endMs: 630_000 })
      .mockResolvedValueOnce({ status: 'ready', startMs: 600_000, endMs: 630_000 });
    render(
      <TracksPanel
        recording={{ ...recording, audioTracks: [recording.audioTracks[1]!] }}
        onRecordingChange={vi.fn()}
        pollMs={5}
      />,
    );
    const t = await screen.findByTestId('track-1');
    fireEvent.change(within(t).getByLabelText('Position d’écoute de la piste 2'), {
      target: { value: '0:10:00' },
    });
    fireEvent.click(within(t).getByRole('button', { name: 'Écouter 30 s' }));
    const audio = await within(t).findByLabelText('Extrait de la piste 2');
    expect(audio.getAttribute('src')).toBe('/api/recordings/rec-1/tracks/1/preview?startMs=600000');
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(prepare).toHaveBeenCalledWith('rec-1', 1, 600_000);
    expect(t.textContent).toContain('00:10:00.000 → 00:10:30.000');
  });

  it('position invalide : message, aucune extraction', async () => {
    vi.spyOn(api, 'tracks').mockResolvedValue({
      tracks: [track({ audioIndex: 0 })],
      toTranscribe: [],
      unconfirmed: [0],
    });
    const prepare = vi.spyOn(api, 'prepareTrackPreview');
    render(<TracksPanel recording={recording} onRecordingChange={vi.fn()} />);
    const t = await screen.findByTestId('track-0');
    fireEvent.change(within(t).getByLabelText('Position d’écoute de la piste 1'), {
      target: { value: 'dix minutes' },
    });
    fireEvent.click(within(t).getByRole('button', { name: 'Écouter 30 s' }));
    expect(await within(t).findByText('Position invalide (h:mm:ss)')).toBeTruthy();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('piste « Jeu » : mesure de la parole (aide) puis déclaration des voix par le créateur', async () => {
    let speech: NonNullable<TrackOverview['speech']> | null = null;
    let speechJob: NonNullable<TrackOverview['speechJob']> | null = null;
    let voices = false;
    const game = () =>
      track({
        audioIndex: 0,
        role: 'game',
        roleSource: 'override',
        confirmed: true,
        transcribeVoices: voices,
        speech,
        speechJob,
      });
    vi.spyOn(api, 'tracks').mockImplementation(async () => ({
      tracks: [game()],
      toTranscribe: [],
      unconfirmed: [],
    }));
    const measure = vi.spyOn(api, 'measureSpeech').mockImplementation(async () => {
      speechJob = { id: 'j', status: 'running', progress: 0.5, error: null };
      setTimeout(() => {
        speechJob = null;
        speech = {
          ratio: 0.18,
          sampledMs: 240_000,
          samples: new Array(12).fill({}),
          measuredAt: 'x',
        };
      }, 5);
      return { job: speechJob };
    });
    const declare = vi.spyOn(api, 'setTrackVoices').mockImplementation(async () => {
      voices = true;
      return { recording };
    });
    render(
      <TracksPanel
        recording={{ ...recording, audioTracks: [{ audioIndex: 0, role: 'game', title: null }] }}
        onRecordingChange={vi.fn()}
        pollMs={5}
      />,
    );
    const box = await screen.findByTestId('game-voices-0');
    expect(box.textContent).toContain('Parole non mesurée');
    expect(box.textContent).toContain('pas une décision');
    fireEvent.click(within(box).getByRole('button', { name: 'Mesurer la parole' }));
    await waitFor(() => expect(box.textContent).toContain('18 %'));
    expect(box.textContent).toContain('12 extrait(s)');
    expect(measure).toHaveBeenCalledWith('rec-1', 0);
    // Jamais coché automatiquement, même avec de la parole mesurée.
    const check = within(box).getByRole('checkbox');
    expect(check).toHaveProperty('checked', false);
    fireEvent.click(check);
    await waitFor(() => expect(declare).toHaveBeenCalledWith('rec-1', 0, true));
    await waitFor(() => expect(box.textContent).toContain('joueurs en jeu'));
  });

  it('aucune mesure ni case pour une piste qui n’est pas « Jeu »', async () => {
    vi.spyOn(api, 'tracks').mockResolvedValue({
      tracks: [track({ audioIndex: 0, role: 'mic' })],
      toTranscribe: [],
      unconfirmed: [0],
    });
    render(<TracksPanel recording={recording} onRecordingChange={vi.fn()} />);
    await screen.findByTestId('track-0');
    expect(screen.queryByTestId('game-voices-0')).toBeNull();
  });
});
