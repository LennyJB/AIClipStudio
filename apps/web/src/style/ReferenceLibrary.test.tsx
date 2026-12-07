import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReferenceLibrary } from './ReferenceLibrary';
import type { ReferenceStorage, StyleReference } from './api';

const ref = (over: Partial<StyleReference> = {}): StyleReference => ({
  id: 'r1',
  kind: 'edited',
  label: 'montage-valorant.mp4',
  fileName: 'montage-valorant.mp4',
  rawFileName: null,
  contentType: null,
  profileId: 'valorant',
  status: 'analyzed',
  analysis: {
    observation: { values: { 'rythme.cutsPerMinute': 14, 'format.vertical': true } },
    summary: { durationMs: 31_000, shots: 7 },
    pair: null,
    limits: ['Non mesurable dans une vidéo : sous-titres, facecam, zooms.'],
  },
  error: null,
  durationMs: 31_000,
  width: 1080,
  height: 1920,
  storage: 'managed',
  sizeBytes: 42 * 1024 * 1024,
  raw: null,
  ...over,
});

/** Faux XMLHttpRequest : le test pilote la progression de l'envoi et la réponse. */
class FakeXHR {
  static all: FakeXHR[] = [];
  static auto: ((x: FakeXHR) => void) | null = null;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: unknown = null;
  status = 0;
  responseText = '';
  responseType = '';
  aborted = false;
  upload: {
    onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null;
  } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k.toLowerCase()] = v;
  }
  send(body: unknown) {
    this.body = body;
    FakeXHR.all.push(this);
    const auto = FakeXHR.auto;
    if (auto) queueMicrotask(() => auto(this));
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ loaded, total, lengthComputable: true });
  }
  respond(status: number, json: unknown) {
    this.status = status;
    this.responseText = JSON.stringify(json);
    this.onload?.();
  }
}

let calls: { url: string; method: string; body: unknown }[];
let references: StyleReference[];
let storage: ReferenceStorage;
let jobStatus: string;

const file = (name: string, size = 1000, type = 'video/mp4') => {
  const f = new File(['x'], name, { type });
  Object.defineProperty(f, 'size', { value: size });
  return f;
};

beforeEach(() => {
  calls = [];
  FakeXHR.all = [];
  FakeXHR.auto = null;
  jobStatus = 'succeeded';
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
  references = [
    ref(),
    ref({
      id: 'r2',
      label: 'en-cours.mov',
      status: 'analyzing',
      analysis: null,
      durationMs: null,
      profileId: null,
    }),
    ref({
      id: 'r3',
      label: 'abime.mp4',
      kind: 'pair',
      rawFileName: 'live.mkv',
      raw: {
        fileName: 'live.mkv',
        storage: 'managed',
        sizeBytes: 450 * 1024 * 1024,
        offsetMs: 3000,
        durationMs: 27_000,
      },
      status: 'failed',
      analysis: null,
      error: { code: 'MEDIA_NOT_FOUND', message: 'Fichier de référence introuvable' },
    }),
  ];
  storage = {
    editedBytes: 126 * 1024 * 1024,
    rawBytes: 450 * 1024 * 1024,
    totalBytes: 576 * 1024 * 1024,
    managedReferences: 3,
    externalReferences: 0,
    freeBytes: 100 * 1024 ** 3,
    marginBytes: 512 * 1024 * 1024,
    maxUploadBytes: 8 * 1024 ** 3,
    editedExtensions: ['.mp4', '.mov', '.m4v'],
    rawExtensions: ['.mkv', '.mp4', '.mov', '.m4v', '.ts'],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, method, body });
      const json = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (url === '/api/style/catalog')
        return json({
          groups: { rythme: 'Rythme' },
          features: [
            {
              key: 'rythme.cutsPerMinute',
              group: 'rythme',
              label: 'Coupes par minute',
              type: { kind: 'number', min: 0, max: 240, unit: '/min' },
              measuredBy: ['reference'],
            },
          ],
        });
      if (url === '/api/style-profiles')
        return json({
          profiles: [
            { id: 'gaming', name: 'Gaming', archived: false },
            { id: 'valorant', name: 'Valorant', archived: false },
          ],
        });
      if (url === '/api/style-references/storage') return json(storage);
      if (url === '/api/style-references' && method === 'GET') return json({ references });
      if (url.endsWith('/analyze'))
        return json({ job: { id: 'j' }, reference: ref({ status: 'analyzing' }) }, 202);
      if (url === '/api/jobs/j')
        return json({ job: { id: 'j', status: jobStatus, progress: 1, error: null } });
      if (url.endsWith('/raw') && method === 'DELETE') return json({ reference: ref() });
      if (url.startsWith('/api/style-references/') && method === 'DELETE')
        return new Response(null, { status: 204 });
      if (url.startsWith('/api/style-references/') && method === 'PATCH')
        return json({ reference: ref() });
      return json({ error: { message: `inattendu ${method} ${url}` } }, 500);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const mount = () => render(<ReferenceLibrary pollMs={5} defaultProfileId="valorant" />);
const picker = () => screen.getByLabelText('Vidéos de référence montées') as HTMLInputElement;
const importButton = () =>
  screen.getByRole('button', { name: 'Importer et analyser' }) as HTMLButtonElement;

describe('ReferenceLibrary', () => {
  it('cartes : miniature, durée, nom, état, taille de la copie, vidéo brute facultative, espace occupé', async () => {
    mount();
    const cards = await screen.findAllByTestId('reference-card');
    expect(cards.map((c) => c.dataset.status)).toEqual(['analyzed', 'analyzing', 'failed']);
    const [done, running, failed] = cards as [HTMLElement, HTMLElement, HTMLElement];
    expect(done.querySelector('img')!.getAttribute('src')).toBe(
      '/api/style-references/r1/thumbnail',
    );
    expect(within(done).getByTestId('reference-duration').textContent).toBe('0:31');
    expect(done.textContent).toContain('Terminée');
    expect(done.textContent).toContain('1080×1920');
    expect(done.textContent).toContain('42 Mo');
    expect(done.textContent).toContain('Coupes par minute');
    expect(done.textContent).toContain('14 /min');
    expect(within(done).getByTestId('reference-raw').textContent).toContain(
      'Vidéo brute : aucune (facultative)',
    );
    within(done).getByRole('button', { name: 'Associer une vidéo brute' });
    expect(running.textContent).toContain('En cours');
    expect(
      (within(running).getByRole('button', { name: 'Analyser' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (
        within(running).getByRole('button', {
          name: 'Associer une vidéo brute',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(failed.textContent).toContain('Fichier de référence introuvable');
    expect(within(failed).getByTestId('reference-raw').textContent).toContain(
      'Brute : live.mkv · extrait 0:03 → 0:30 · 450 Mo',
    );
    within(failed).getByRole('button', { name: 'Retirer la vidéo brute' });
    expect(screen.getByTestId('reference-counts').textContent).toBe(
      '1 terminée(s) · 1 en cours · 1 en erreur',
    );
    await waitFor(() =>
      expect(screen.getByTestId('reference-storage').textContent).toContain(
        'Espace occupé : 576 Mo (montées 126 Mo · brutes 450 Mo) · libre : 100 Go',
      ),
    );
    // Miniature introuvable : remplacée par une icône, jamais par une fausse image.
    fireEvent.error(done.querySelector('img')!);
    expect(done.querySelector('img')).toBeNull();
    expect(done.querySelector('.ref-thumb-missing')).not.toBeNull();
  });

  it('sélecteur de fichiers : vrai <input type="file"> multiple, ouvert par « Parcourir les fichiers » ; aucun champ de chemin', async () => {
    mount();
    await screen.findAllByTestId('reference-card');
    const input = picker();
    expect(input.type).toBe('file');
    expect(input.multiple).toBe(true);
    await waitFor(() => expect(input.accept).toBe('.mp4,.mov,.m4v'));
    const click = vi.spyOn(input, 'click');
    fireEvent.click(screen.getByRole('button', { name: 'Parcourir les fichiers' }));
    expect(click).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText(/Chemin/u)).toBeNull();
    expect(screen.queryByPlaceholderText(/C:\\/u)).toBeNull();
    expect(importButton().disabled).toBe(true);
    expect(screen.getByTestId('reference-selection').textContent).toContain(
      'Aucun fichier sélectionné',
    );
  });

  it('fichiers choisis : noms affichés ; format et taille refusés clairement ; bouton actif seulement avec un fichier valide', async () => {
    mount();
    await screen.findAllByTestId('reference-card');
    await waitFor(() => expect(picker().accept).toBe('.mp4,.mov,.m4v'));
    fireEvent.change(picker(), {
      target: { files: [file('brut.mkv'), file('enorme.mp4', 9 * 1024 ** 3), file('vide.mov', 0)] },
    });
    const list = screen.getByTestId('reference-imports');
    expect(list.textContent).toContain('brut.mkv');
    expect(list.textContent).toContain('Format non pris en charge (.mkv) : MP4, MOV, M4V attendus');
    expect(list.textContent).toContain('Trop volumineux : 9 Go (8 Go au plus)');
    expect(list.textContent).toContain('Fichier vide');
    expect(importButton().disabled).toBe(true);
    fireEvent.change(picker(), { target: { files: [file('montage.mp4', 3 * 1024 * 1024)] } });
    expect(screen.getByTestId('reference-imports').textContent).toContain('montage.mp4');
    expect(screen.getByTestId('reference-selection').textContent).toBe(
      '1 vidéo(s) prête(s) · 3 Mo · pour « Valorant »',
    );
    expect(importButton().disabled).toBe(false);
    // Désélection : plus rien de valide, bouton de nouveau désactivé.
    fireEvent.click(screen.getByRole('button', { name: 'Désélectionner montage.mp4' }));
    expect(importButton().disabled).toBe(true);
  });

  it('import : envoi du fichier réel avec progression, puis analyse suivie jusqu’à la fin ; erreur d’un fichier affichée sans bloquer les autres', async () => {
    mount();
    await screen.findAllByTestId('reference-card');
    await waitFor(() => expect(picker().accept).toBe('.mp4,.mov,.m4v'));
    const a = file('a.mp4', 2000);
    const b = file('b.mov', 4000);
    fireEvent.change(picker(), { target: { files: [a, b] } });
    fireEvent.click(importButton());
    await waitFor(() => expect(FakeXHR.all).toHaveLength(1));
    const x = FakeXHR.all[0]!;
    expect(x.method).toBe('POST');
    expect(x.url).toBe('/api/style-references/upload?name=a.mp4&profileId=valorant');
    expect(x.headers['content-type']).toBe('application/octet-stream');
    expect(x.body).toBe(a); // le fichier lui-même, jamais un chemin
    act(() => x.progress(1000, 2000));
    const bar = screen.getByRole('progressbar', { name: 'Envoi de a.mp4' });
    expect(bar.getAttribute('aria-valuenow')).toBe('50');
    expect(screen.getByTestId('reference-imports').textContent).toContain('envoi');
    act(() =>
      x.respond(201, { created: true, reference: ref({ id: 'new-a', status: 'pending' }) }),
    );
    await waitFor(() => expect(FakeXHR.all).toHaveLength(2));
    expect(calls.some((c) => c.url === '/api/style-references/new-a/analyze')).toBe(true);
    expect(calls.some((c) => c.url === '/api/jobs/j')).toBe(true);
    const y = FakeXHR.all[1]!;
    expect(y.url).toBe('/api/style-references/upload?name=b.mov&profileId=valorant');
    act(() =>
      y.respond(422, {
        error: { code: 'MEDIA_UNSUPPORTED', message: 'Ce fichier n’a pas de piste vidéo' },
      }),
    );
    const items = await screen.findAllByRole('listitem');
    await waitFor(() => expect(items[0]!.dataset.status).toBe('done'));
    expect(items[0]!.textContent).toContain('importée et analysée');
    await waitFor(() => expect(items[1]!.dataset.status).toBe('error'));
    expect(items[1]!.textContent).toContain('Ce fichier n’a pas de piste vidéo');
  });

  it('StrictMode (développement) : l’analyse est suivie jusqu’à sa vraie fin, puis le bouton redevient disponible', async () => {
    render(
      <StrictMode>
        <ReferenceLibrary pollMs={5} defaultProfileId="valorant" />
      </StrictMode>,
    );
    await screen.findAllByTestId('reference-card');
    await waitFor(() => expect(picker().accept).toBe('.mp4,.mov,.m4v'));
    jobStatus = 'running';
    fireEvent.change(picker(), { target: { files: [file('a.mp4', 2000)] } });
    fireEvent.click(importButton());
    await waitFor(() => expect(FakeXHR.all).toHaveLength(1));
    act(() =>
      FakeXHR.all[0]!.respond(201, {
        created: true,
        reference: ref({ id: 'new-a', status: 'pending' }),
      }),
    );
    await waitFor(() =>
      expect(calls.filter((c) => c.url === '/api/jobs/j').length).toBeGreaterThan(2),
    );
    const item = screen.getByRole('listitem');
    expect(item.dataset.status).toBe('analyzing');
    screen.getByRole('button', { name: 'Annuler' });
    jobStatus = 'succeeded';
    await waitFor(() => expect(item.dataset.status).toBe('done'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Annuler' })).toBeNull());
    expect(screen.getByTestId('reference-selection').textContent).toBe(
      '0 vidéo(s) prête(s) · 0 Ko · pour « Valorant »',
    );
  });

  it('import annulé pendant l’envoi : requête interrompue, rien d’analysé ; doublon signalé', async () => {
    mount();
    await screen.findAllByTestId('reference-card');
    await waitFor(() => expect(picker().accept).toBe('.mp4,.mov,.m4v'));
    fireEvent.change(picker(), { target: { files: [file('a.mp4')] } });
    fireEvent.click(importButton());
    await waitFor(() => expect(FakeXHR.all).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Annuler' }));
    expect(FakeXHR.all[0]!.aborted).toBe(true);
    await waitFor(() =>
      expect(screen.getByTestId('reference-imports').textContent).toContain(
        'Envoi annulé : rien n’a été conservé',
      ),
    );
    expect(calls.some((c) => c.url.endsWith('/analyze'))).toBe(false);

    FakeXHR.auto = (x) => x.respond(200, { created: false, reference: ref() });
    fireEvent.change(picker(), { target: { files: [file('deja.mp4')] } });
    fireEvent.click(importButton());
    await waitFor(() =>
      expect(screen.getByTestId('reference-imports').textContent).toContain(
        'Déjà dans la bibliothèque',
      ),
    );
    expect(calls.some((c) => c.url.endsWith('/analyze'))).toBe(false);
  });

  it('espace disque insuffisant : import refusé avant tout envoi', async () => {
    storage = { ...storage, freeBytes: 600 * 1024 * 1024 };
    mount();
    await screen.findAllByTestId('reference-card');
    await waitFor(() => expect(picker().accept).toBe('.mp4,.mov,.m4v'));
    fireEvent.change(picker(), { target: { files: [file('a.mp4', 200 * 1024 * 1024)] } });
    expect(within(screen.getByTestId('reference-upload')).getByRole('alert').textContent).toContain(
      'Espace disque insuffisant',
    );
    expect(importButton().disabled).toBe(true);
  });

  it('vidéo brute : extrait choisi puis envoyé (PUT), analyse relancée ; extrait invalide refusé', async () => {
    mount();
    const [done] = await screen.findAllByTestId('reference-card');
    fireEvent.click(within(done!).getByRole('button', { name: 'Associer une vidéo brute' }));
    const dialog = await screen.findByTestId('raw-dialog');
    const input = within(dialog).getByLabelText('Vidéo brute') as HTMLInputElement;
    expect(input.type).toBe('file');
    expect(input.accept).toBe('.mkv,.mp4,.mov,.m4v,.ts');
    const send = screen.getByRole('button', { name: 'Associer et analyser' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    const live = file('live.mkv', 6 * 1024 ** 3, 'video/x-matroska');
    fireEvent.change(input, { target: { files: [live] } });
    expect(within(dialog).getByTestId('raw-file-name').textContent).toBe('live.mkv · 6 Go');
    fireEvent.change(within(dialog).getByLabelText('Début de l’extrait'), {
      target: { value: '1:00:00' },
    });
    fireEvent.change(within(dialog).getByLabelText('Fin de l’extrait'), {
      target: { value: '59:00' },
    });
    expect(within(dialog).getByRole('alert').textContent).toContain('au moins 1 s');
    expect(send.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Fin de l’extrait'), {
      target: { value: '1:05:30' },
    });
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(FakeXHR.all).toHaveLength(1));
    const x = FakeXHR.all[0]!;
    expect(x.method).toBe('PUT');
    expect(x.url).toBe('/api/style-references/r1/raw?name=live.mkv&startMs=3600000&endMs=3930000');
    expect(x.body).toBe(live);
    act(() => x.progress(3 * 1024 ** 3, 6 * 1024 ** 3));
    expect(
      screen
        .getByRole('progressbar', { name: 'Envoi de la vidéo brute' })
        .getAttribute('aria-valuenow'),
    ).toBe('50');
    act(() => x.respond(200, { reference: ref({ kind: 'pair' }) }));
    await waitFor(() => expect(screen.queryByTestId('raw-dialog')).toBeNull());
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/style-references/r1/analyze')).toBe(true),
    );
  });

  it('vidéo brute : format refusé ; fichier entier possible', async () => {
    mount();
    const [done] = await screen.findAllByTestId('reference-card');
    fireEvent.click(within(done!).getByRole('button', { name: 'Associer une vidéo brute' }));
    const dialog = await screen.findByTestId('raw-dialog');
    const input = within(dialog).getByLabelText('Vidéo brute') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file('brut.avi')] } });
    expect(within(dialog).getByRole('alert').textContent).toContain(
      'Format non pris en charge (.avi)',
    );
    fireEvent.change(input, { target: { files: [file('brut.mkv', 5000)] } });
    fireEvent.click(within(dialog).getByLabelText('La vidéo entière'));
    FakeXHR.auto = (x) => x.respond(200, { reference: ref({ kind: 'pair' }) });
    fireEvent.click(screen.getByRole('button', { name: 'Associer et analyser' }));
    await waitFor(() => expect(FakeXHR.all).toHaveLength(1));
    expect(FakeXHR.all[0]!.url).toBe('/api/style-references/r1/raw?name=brut.mkv');
  });

  it('retirer la vidéo brute : après confirmation, la référence montée reste et est ré-analysée', async () => {
    mount();
    const cards = await screen.findAllByTestId('reference-card');
    fireEvent.click(within(cards[2]!).getByRole('button', { name: 'Retirer la vidéo brute' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('reste dans la bibliothèque');
    expect(dialog.textContent).toContain('Votre fichier d’origine n’est pas touché');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retirer la vidéo brute' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/r3/raw'))).toBe(true),
    );
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/style-references/r3/analyze')).toBe(true),
    );
  });

  it('relancer l’analyse, changer de profil ; retrait seulement après confirmation (original jamais supprimé)', async () => {
    mount();
    const [done] = await screen.findAllByTestId('reference-card');
    fireEvent.click(within(done!).getByRole('button', { name: 'Relancer l’analyse' }));
    await waitFor(() =>
      expect(calls.some((c) => c.url === '/api/style-references/r1/analyze')).toBe(true),
    );
    fireEvent.change(within(done!).getByLabelText('Profil de montage-valorant.mp4'), {
      target: { value: 'gaming' },
    });
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ profileId: 'gaming' });
    await waitFor(() =>
      expect(
        (
          within(done!).getByRole('button', {
            name: 'Retirer montage-valorant.mp4',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(within(done!).getByRole('button', { name: 'Retirer montage-valorant.mp4' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('ses copies dans le stockage d’AI Clip Studio');
    expect(dialog.textContent).toContain('ni modifié ni supprimé de votre ordinateur');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retirer' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
    expect(calls.find((c) => c.method === 'DELETE')!.url).toBe('/api/style-references/r1');
  });

  it('filtre par profil', async () => {
    mount();
    await screen.findAllByTestId('reference-card');
    fireEvent.change(screen.getByLabelText('Filtrer par profil'), { target: { value: 'none' } });
    expect(
      screen.getAllByTestId('reference-card').map((c) => c.getAttribute('aria-label')),
    ).toEqual(['en-cours.mov']);
  });
});
