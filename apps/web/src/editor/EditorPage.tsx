/**
 * Page de l'éditeur (étape 7) : ouverte depuis « Clips » (`#/editeur/<projet>`). Assemble l'état
 * (journal, file, brouillon, onglets), le lecteur (canvas avec aplats, Web Audio des pistes
 * autorisées), la timeline, les inspecteurs, l'historique et le rendu FFmpeg.
 *
 * Mise en page en 4 zones (PR B) : barre supérieure (titre, annuler / rétablir, version,
 * paramètres, Exporter), panneau d'outils à onglets (gauche), aperçu (centre), inspecteur
 * contextuel (droite), timeline redimensionnable (bas). Tailles des panneaux mémorisées.
 *
 * Raccourcis (§4) : S couper, F arrêt sur image, Q / W rogner avant / après la tête de lecture,
 * Suppr (sélection ; segment avec décalage), Maj+Suppr (segment sans décalage), Ctrl+C / V / D
 * copier, coller, dupliquer, Alt+↑ / ↓ ordre d'un calque, Échap, J / K / L, ← / → image par image,
 * Ctrl+Z / Ctrl+Maj+Z (ou Ctrl+Y), + / − zoom de la timeline.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { segmentsV2, totalEditDuration } from '@acs/timeline';
import { clipsApi, type RenderRow } from '../api';
import {
  deleteSegment,
  freezeAt,
  GestureError,
  splitAt,
  trimToPlayhead,
  type Gesture,
} from './actions';
import { editorApi, type EditorMedia } from './api';
import { openDrafts, memoryDrafts, type DraftStore } from './drafts';
import { Inspector } from './inspector/Inspector';
import { EditorMediaSession } from './player/media';
import { LayerHandles } from './player/LayerHandles';
import { Player } from './player/Player';
import { PANELS, Splitter, usePanelSizes } from './Splitter';
import { browserDeps, createEditorStore, entryLabel, isEditable, type EditorDeps } from './store';
import { Timeline } from './timeline/Timeline';
import { libraryApi, type LibraryApi } from '../library/api';
import { useLibrary } from '../library/useLibrary';
import { createUiStore } from './ui-store';
import {
  copyItems,
  deleteItems,
  duplicateItems,
  pasteItems,
  restackItems,
  toItemRef,
  toSelection,
  type ClipboardItem,
  type ItemRef,
} from './items';
import { ToolPanel } from './tools/ToolPanel';
import {
  dropGesture,
  isToolDrag,
  readToolPayload,
  type DropTarget,
  type ToolPayload,
} from './tools/dnd';

const uuid = () => crypto.randomUUID();

export interface EditorPageProps {
  projectId: string;
  onClose: () => void;
  /** Injection pour les tests (API simulée, brouillon en mémoire). */
  deps?: (Partial<EditorDeps> & { media?: boolean; library?: LibraryApi }) | undefined;
}

export function EditorPage({ projectId, onClose, deps }: EditorPageProps) {
  const [drafts, setDrafts] = useState<DraftStore | null>(deps?.drafts ?? null);
  useEffect(() => {
    if (drafts) return;
    let alive = true;
    void openDrafts()
      .catch(() => memoryDrafts())
      .then((d) => alive && setDrafts(d));
    return () => {
      alive = false;
    };
  }, [drafts]);
  if (!drafts) return <p>Ouverture de l’éditeur…</p>;
  return <Editor projectId={projectId} onClose={onClose} drafts={drafts} deps={deps} />;
}

function Editor({ projectId, onClose, drafts, deps }: EditorPageProps & { drafts: DraftStore }) {
  const store = useMemo(
    () => createEditorStore(projectId, { ...browserDeps(editorApi, drafts), ...deps, drafts }),
    [projectId, drafts, deps],
  );
  const ui = useMemo(() => createUiStore(), []);
  const s = useStore(store);
  const playhead = useStore(ui, (x) => x.playheadMs);
  const selection = useStore(ui, (x) => x.selection);
  const multi = useStore(ui, (x) => x.multi);
  const pxPerSec = useStore(ui, (x) => x.pxPerSec);
  const snapping = useStore(ui, (x) => x.snapping);
  const [media, setMedia] = useState<EditorMedia | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  // Bibliothèque de médias : état des fichiers (présents ou manquants) vu par le serveur.
  const library = useLibrary(deps?.library ?? libraryApi);
  // Session de médias (bail, jetons) : identifiant propre à cet onglet.
  const [session] = useState(() => new EditorMediaSession(projectId, uuid(), editorApi));
  // Vignettes (image source masquée) : fond du recadrage à la souris dans l'inspecteur.
  const [sprite, setSprite] = useState<string | null>(null);
  const panels = usePanelSizes();
  useEffect(() => {
    let alive = true;
    if (media?.thumbnails) void session.url(media.thumbnails.id).then((u) => alive && setSprite(u));
    return () => {
      alive = false;
    };
  }, [media?.thumbnails, session]);

  useEffect(() => {
    void store.getState().load();
    return () => store.getState().dispose();
  }, [store]);

  // Médias de travail (bail, jetons) : seulement si la page n'est pas en test sans médias.
  useEffect(() => {
    if (deps?.media === false) return;
    const ctrl = new AbortController();
    const ses = session;
    ses
      .start(setMedia, ctrl.signal)
      .catch((err: unknown) => setMediaError(err instanceof Error ? err.message : String(err)));
    const release = () => void ses.stop();
    window.addEventListener('pagehide', release);
    return () => {
      ctrl.abort();
      window.removeEventListener('pagehide', release);
      void ses.stop();
    };
  }, [session, deps?.media]);

  // Décision d'audio exporté changée (accord donné ou révoqué) : médias de travail re-préparés,
  // pour les seules pistes autorisées aujourd'hui.
  // Clé de la DERNIÈRE décision vérifiée : pendant une panne de vérification (pistes bloquées),
  // aucune préparation n'est relancée ; au rétablissement, seulement si la décision a changé.
  const audioKey = useStore(store, (x) =>
    x.server && !x.audioUnverified
      ? x.server.audio.selected.map((t) => t.audioIndex).join(',')
      : null,
  );
  const seenAudioKey = useRef<string | null>(null);
  useEffect(() => {
    if (deps?.media === false || audioKey === null) return;
    const previous = seenAudioKey.current;
    seenAudioKey.current = audioKey;
    // Premier chargement : la préparation initiale suffit. Ensuite, toute différence (accord
    // retiré, y compris la dernière piste, ou accordé) relance la préparation.
    if (previous === null || previous === audioKey) return;
    void session.refresh(setMedia).catch(() => {});
  }, [audioKey, session, deps?.media]);

  const editable = isEditable(s);
  const doc = s.doc;
  const total = doc ? totalEditDuration(segmentsV2(doc.segments)) : 0;

  const gesture = useCallback(
    (g: Gesture) => {
      if (!g.ops.length) {
        store.setState({ notice: g.summary });
        return;
      }
      void store.getState().dispatch(g.ops, g.summary);
    },
    [store],
  );
  const tryGesture = useCallback(
    (f: () => Gesture) => {
      try {
        gesture(f());
      } catch (err) {
        store.setState({ notice: err instanceof GestureError ? err.message : String(err) });
      }
    },
    [gesture, store],
  );

  // Presse-papiers de l'éditeur (Ctrl+C / Ctrl+V) : propre à cet onglet, jamais envoyé.
  const clipboard = useRef<ClipboardItem[]>([]);

  /** Éléments déplaçables sélectionnés (multi-sélection comprise). */
  const selectedItems = useCallback((): ItemRef[] => {
    const d = store.getState().doc;
    if (!d) return [];
    const st = ui.getState();
    const list = st.multi.length ? st.multi : st.selection ? [st.selection] : [];
    return list.map((x) => toItemRef(d, x)).filter((x): x is ItemRef => x !== null);
  }, [store, ui]);

  // Raccourcis clavier.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'))
        return;
      const d = store.getState().doc;
      if (!d) return;
      const t = ui.getState().playheadMs;
      const mod = e.ctrlKey || e.metaKey;
      const frame = 1000 / (store.getState().server?.recording.fps ?? 30);
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if (mod && key === 'z') {
        e.preventDefault();
        void (e.shiftKey ? store.getState().redo() : store.getState().undo());
      } else if (mod && key === 'y') {
        e.preventDefault();
        void store.getState().redo();
      } else if (mod && key === 'c') {
        const items = selectedItems();
        if (!items.length) return;
        e.preventDefault();
        clipboard.current = copyItems(d, items);
        store.setState({ notice: `${clipboard.current.length} élément(s) copié(s).` });
      } else if (mod && key === 'v') {
        e.preventDefault();
        try {
          const r = pasteItems(d, clipboard.current, t, uuid);
          gesture(r.gesture);
          ui.getState().selectMany(r.refs.map(toSelection));
        } catch (err) {
          store.setState({ notice: err instanceof GestureError ? err.message : String(err) });
        }
      } else if (mod && key === 'd') {
        e.preventDefault();
        try {
          const r = duplicateItems(d, selectedItems(), uuid);
          gesture(r.gesture);
          ui.getState().selectMany(r.refs.map(toSelection));
        } catch (err) {
          store.setState({ notice: err instanceof GestureError ? err.message : String(err) });
        }
      } else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const items = selectedItems();
        if (!items.length) return;
        e.preventDefault();
        tryGesture(() => restackItems(d, items, e.key === 'ArrowUp' ? 1 : -1));
      } else if (!mod && key === 's') {
        e.preventDefault();
        tryGesture(() => splitAt(d, t, uuid));
      } else if (!mod && key === 'f') {
        e.preventDefault();
        tryGesture(() => freezeAt(d, t, 1000, uuid));
      } else if (!mod && (key === 'q' || key === 'w')) {
        e.preventDefault();
        tryGesture(() => trimToPlayhead(d, t, key === 'q' ? 'start' : 'end'));
      } else if (e.key === 'Escape') {
        ui.getState().select(null);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        const sel = ui.getState().selection;
        const items = selectedItems();
        if (items.length) {
          e.preventDefault();
          tryGesture(() => deleteItems(d, items));
          ui.getState().select(null);
        } else if (sel?.kind === 'segment') {
          e.preventDefault();
          tryGesture(() => deleteSegment(d, sel.id, !e.shiftKey, uuid));
          ui.getState().select(null);
        }
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        if (!ui.getState().playing)
          ui.getState().setPlayhead(
            Math.max(0, Math.min(total - 1, t + (e.key === 'ArrowLeft' ? -frame : frame))),
          );
      } else if (key === 'k' || e.key === ' ') {
        e.preventDefault();
        if (e.key === ' ' || ui.getState().playing)
          window.dispatchEvent(new Event('acs-editor-toggle'));
      } else if (key === 'l') {
        if (!ui.getState().playing) window.dispatchEvent(new Event('acs-editor-toggle'));
      } else if (key === 'j') {
        if (ui.getState().playing) window.dispatchEvent(new Event('acs-editor-toggle'));
        ui.getState().setPlayhead(Math.max(0, t - 1000));
      } else if (e.key === '+' || e.key === '=') {
        ui.getState().setZoom(ui.getState().pxPerSec * 1.25);
      } else if (e.key === '-') {
        ui.getState().setZoom(ui.getState().pxPerSec / 1.25);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store, ui, total, tryGesture, gesture, selectedItems]);

  /** Dépôt d'un outil (panneau gauche) sur la timeline ou l'aperçu : UN geste. */
  const dropTool = useCallback(
    (payload: ToolPayload, target: DropTarget) => {
      const d = store.getState().doc;
      if (!d || !isEditable(store.getState())) return;
      tryGesture(() => dropGesture(d, payload, target, uuid));
    },
    [store, tryGesture],
  );
  const [dropHover, setDropHover] = useState(false);

  if (s.status === 'loading') return <p>Chargement du projet…</p>;
  if (s.status === 'error' || !s.server || !doc) {
    return (
      <div className="editor-page">
        <p className="error" role="alert">
          {s.error ?? 'Projet indisponible'}
        </p>
        <button type="button" onClick={onClose}>
          Retour
        </button>
      </div>
    );
  }

  const server = s.server;
  const undoLabel =
    server.history.undo !== null ? entryLabel(s.entries, server.history.undo, s.clientId) : null;
  const redoLabel =
    server.history.redo !== null ? entryLabel(s.entries, server.history.redo, s.clientId) : null;
  const pendingUndo = s.pending.at(-1);
  const disabledMasks = doc.masks.filter((m) => m.mode === 'off');
  const single = server.recording.audioTracks.length === 1;

  return (
    <div className="editor-page editor-b" data-testid="editor-page" style={panels.style}>
      <header className="editor-topbar" aria-label="Barre de l’éditeur">
        <button type="button" onClick={onClose} title="Retour aux projets de clip">
          ← Projets
        </button>
        <h2 className="editor-title" title={server.title ?? undefined}>
          {server.title || 'Clip sans titre'}
        </h2>
        <span className="editor-format" title="Format rendu : vertical 1080 × 1920">
          9:16
        </span>
        <span className="small muted" data-testid="editor-version">
          version {server.version}
          {s.pending.length ? ` · ${s.pending.length} geste(s) en attente` : ' · enregistré'}
          {s.offline ? ' · hors ligne' : ''}
        </span>
        <span className="editor-history">
          <button
            type="button"
            disabled={!editable || (!pendingUndo && !undoLabel)}
            onClick={() => void store.getState().undo()}
            title={
              pendingUndo
                ? `Annuler : ${pendingUndo.summary} (non envoyé) — Ctrl+Z`
                : undoLabel
                  ? `Annuler : ${undoLabel} — Ctrl+Z`
                  : 'Annuler (Ctrl+Z)'
            }
            data-testid="undo"
          >
            ↶{' '}
            <span className="editor-history-label">
              {pendingUndo
                ? `Annuler : ${pendingUndo.summary}`
                : undoLabel
                  ? `Annuler : ${undoLabel}`
                  : 'Annuler'}
            </span>
          </button>
          <button
            type="button"
            disabled={!editable || !redoLabel || s.pending.length > 0}
            onClick={() => void store.getState().redo()}
            title={redoLabel ? `Rétablir : ${redoLabel} — Ctrl+Maj+Z` : 'Rétablir (Ctrl+Maj+Z)'}
            data-testid="redo"
          >
            ↷{' '}
            <span className="editor-history-label">
              {redoLabel ? `Rétablir : ${redoLabel}` : 'Rétablir'}
            </span>
          </button>
        </span>
        <span className="editor-topbar-spacer" />
        <details className="ed-menu" data-testid="project-settings">
          <summary>Paramètres</summary>
          <div className="ed-pop">
            <label className="insp-field">
              Mode{' '}
              <select
                value={doc.mode}
                disabled={!editable}
                onChange={(e) =>
                  gesture({
                    ops: [{ type: 'setMode', mode: e.target.value as 'fidele' | 'enrichi' }],
                    summary: `mode ${e.target.value}`,
                  })
                }
              >
                <option value="fidele">Fidèle</option>
                <option value="enrichi">Enrichi</option>
              </select>
            </label>
            <label className="insp-field">
              <input
                type="checkbox"
                checked={doc.audio.loudnorm.enabled}
                disabled={!editable}
                onChange={(e) =>
                  gesture({
                    ops: [{ type: 'setAudioConfig', loudnorm: e.target.checked }],
                    summary: 'normalisation du volume',
                  })
                }
              />{' '}
              Normalisation (−14 LUFS, export seulement)
            </label>
            <label className="insp-field">
              <input
                type="checkbox"
                checked={doc.audio.silent}
                disabled={!editable}
                onChange={(e) =>
                  gesture({
                    ops: [{ type: 'setAudioConfig', silent: e.target.checked }],
                    summary: e.target.checked ? 'export sans son' : 'export avec son',
                  })
                }
              />{' '}
              Export sans son
            </label>
            <button
              type="button"
              disabled={s.pending.length > 0}
              onClick={() =>
                void editorApi
                  .checkpoint(projectId)
                  .then(() => store.setState({ notice: 'Version enregistrée.' }))
              }
            >
              Enregistrer une version
            </button>
            <details className="editor-journal">
              <summary>
                Historique ({s.entries.length} dernières entrées ; le journal reste complet)
              </summary>
              <ol reversed>
                {[...s.entries].reverse().map((e) => (
                  <li key={e.seq}>
                    n° {e.seq} ·{' '}
                    {e.kind === 'undo'
                      ? 'annulation'
                      : e.kind === 'redo'
                        ? 'rétablissement'
                        : entryLabel(s.entries, e.seq, s.clientId)}
                  </li>
                ))}
              </ol>
            </details>
            <ShortcutsHelp />
          </div>
        </details>
        <EditorRender
          projectId={projectId}
          editable={server.editable}
          saving={s.pending.length > 0}
        />
      </header>

      <div className="editor-notices">
        {!server.editable && (
          <p className="warning" role="status" data-testid="read-only">
            Lecture seule : la proposition n’est plus acceptée. Aucune modification n’est possible.
          </p>
        )}
        {s.audioUnverified && (
          <p className="warning" role="alert" data-testid="audio-unverified">
            ⚠ Vérification des autorisations audio indisponible : toutes les pistes sont bloquées
            (aucune lecture du son) et les sous-titres des sources audio sont masqués (les
            sous-titres ajoutés restent affichés) jusqu’à une nouvelle réponse du serveur.
          </p>
        )}
        {!s.draftsPersistent && (
          <p className="warning small" role="status">
            Brouillon local indisponible (navigation privée ?) : l’édition reste possible, mais une
            fermeture brutale perdrait les gestes pas encore enregistrés.
          </p>
        )}
        {disabledMasks.length > 0 && (
          <p className="warning" role="alert" data-testid="masks-disabled">
            ⚠ {disabledMasks.length} zone(s) masquée(s) désactivée(s) : des informations sensibles
            peuvent être visibles dans l’aperçu et dans l’export.
          </p>
        )}
        {single && (
          <p className="small muted">
            Enregistrement à piste unique « Tout » : un seul gain global, aucune séparation des
            sources.
          </p>
        )}
        {mediaError && <p className="error small">{mediaError}</p>}
        {s.textsError && <p className="warning small">Sous-titres non affichés : {s.textsError}</p>}
        {s.notice && (
          <p className="notice" role="status" data-testid="notice">
            {s.notice}{' '}
            <button type="button" onClick={() => store.getState().dismissNotice()}>
              ×
            </button>
          </p>
        )}
        {s.maskPrompt && (
          <div className="warning" role="alertdialog" aria-label="Confirmer le risque">
            <p>{s.maskPrompt.message}</p>
            <button type="button" onClick={() => void store.getState().confirmMaskPrompt()}>
              Je confirme le risque
            </button>
            <button type="button" onClick={() => store.getState().cancelMaskPrompt()}>
              Annuler
            </button>
          </div>
        )}
        {s.conflict && (
          <section className="warning" role="alert" aria-label="Conflit" data-testid="conflict">
            <p>{s.conflict.message}</p>
            <button type="button" onClick={() => void store.getState().reloadAfterConflict()}>
              Recharger (sans perte)
            </button>
            <ul>
              {s.conflict.batches.map((b) => (
                <li key={b.requestId}>
                  {b.summary}{' '}
                  <button type="button" onClick={() => void store.getState().reapply(b.requestId)}>
                    Réappliquer
                  </button>
                  <button type="button" onClick={() => void store.getState().discard(b.requestId)}>
                    Abandonner
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      <div className="editor-workspace">
        <ToolPanel
          projectId={projectId}
          doc={doc}
          server={server}
          playheadMs={playhead}
          editable={editable}
          selection={selection}
          uuid={uuid}
          onGesture={gesture}
          library={library}
          libraryApi={deps?.library ?? libraryApi}
        />
        <Splitter
          axis="x"
          sign={1}
          value={panels.left}
          bounds={PANELS.left}
          onChange={panels.setLeft}
          label="Largeur du panneau d’outils"
          testId="splitter-left"
        />
        <section
          className={`editor-center${dropHover ? ' drop-hover' : ''}`}
          aria-label="Aperçu"
          data-testid="editor-center"
          onDragOver={(e) => {
            if (!isToolDrag(e) || !editable) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            setDropHover(true);
          }}
          onDragLeave={() => setDropHover(false)}
          onDrop={(e) => {
            setDropHover(false);
            const payload = readToolPayload(e);
            if (!payload) return;
            e.preventDefault();
            // Point de dépôt sur l'image 9:16 (centre du calque déposé).
            const stage = (e.currentTarget as HTMLElement).querySelector('.editor-stage');
            const r = stage?.getBoundingClientRect();
            const point =
              r && r.width > 0 && r.height > 0
                ? {
                    x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
                    y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
                  }
                : undefined;
            dropTool(payload, { atMs: ui.getState().playheadMs, point });
          }}
        >
          <Player
            doc={doc}
            server={server}
            texts={s.texts}
            media={media}
            session={session}
            ui={ui}
            library={library}
          >
            <LayerHandles
              doc={doc}
              playheadMs={playhead}
              editable={editable}
              selection={selection}
              onSelect={(x) => ui.getState().select(x)}
              onGesture={gesture}
            />
          </Player>
        </section>
        <Splitter
          axis="x"
          sign={-1}
          value={panels.right}
          bounds={PANELS.right}
          onChange={panels.setRight}
          label="Largeur de l’inspecteur"
          testId="editor-splitter"
        />
        <Inspector
          doc={doc}
          server={server}
          texts={s.texts}
          selection={selection}
          multi={multi}
          playheadMs={playhead}
          editable={editable}
          uuid={uuid}
          onGesture={gesture}
          onSelect={(x) => ui.getState().select(x)}
          library={library}
          libraryApi={deps?.library ?? libraryApi}
          thumbs={
            sprite && media?.thumbnails?.layout ? { sprite, layout: media.thumbnails.layout } : null
          }
        />
      </div>

      <Splitter
        axis="y"
        sign={-1}
        value={panels.bottom}
        bounds={PANELS.bottom}
        onChange={panels.setBottom}
        label="Hauteur de la timeline"
        testId="splitter-bottom"
      />
      <div className="editor-bottom">
        <div className="editor-toolbar" role="toolbar" aria-label="Montage">
          <button
            type="button"
            disabled={!editable}
            onClick={() => tryGesture(() => splitAt(doc, playhead, uuid))}
            data-testid="split"
            title="Couper à la tête de lecture (S)"
          >
            Couper (S)
          </button>
          <button
            type="button"
            disabled={!editable}
            onClick={() => tryGesture(() => freezeAt(doc, playhead, 1000, uuid))}
            title="Arrêt sur image d’une seconde (F)"
          >
            Arrêt sur image (F)
          </button>
          <button
            type="button"
            disabled={!editable}
            onClick={() => tryGesture(() => trimToPlayhead(doc, playhead, 'start'))}
            title="Supprimer le début du passage jusqu’à la tête de lecture (Q)"
          >
            Rogner avant (Q)
          </button>
          <button
            type="button"
            disabled={!editable}
            onClick={() => tryGesture(() => trimToPlayhead(doc, playhead, 'end'))}
            title="Supprimer la fin du passage après la tête de lecture (W)"
          >
            Rogner après (W)
          </button>
          <button
            type="button"
            onClick={() => ui.getState().setZoom(pxPerSec / 1.25)}
            aria-label="Dézoomer la timeline"
            title="Dézoomer (−)"
          >
            −
          </button>
          <button
            type="button"
            onClick={() => ui.getState().setZoom(pxPerSec * 1.25)}
            aria-label="Zoomer la timeline"
            title="Zoomer (+)"
          >
            +
          </button>
          <label className="small" title="Aimanter aux bords, à la tête de lecture et aux mots">
            <input
              type="checkbox"
              checked={snapping}
              onChange={() => ui.getState().toggleSnapping()}
            />{' '}
            Aimantation
          </label>
          {multi.length > 1 && (
            <span className="small" data-testid="multi-count">
              {multi.length} éléments sélectionnés
            </span>
          )}
          <span className="small muted">Durée : {(total / 1000).toFixed(2)} s</span>
        </div>
        <Timeline
          doc={doc}
          server={server}
          ui={ui}
          editable={editable}
          media={media}
          session={session}
          texts={s.texts}
          onGesture={gesture}
          onDropTool={dropTool}
          library={library}
        />
      </div>
    </div>
  );
}

/** Aide des raccourcis (menu Paramètres). */
function ShortcutsHelp() {
  return (
    <details className="editor-shortcuts">
      <summary>Raccourcis clavier</summary>
      <dl className="small">
        <dt>Espace / K</dt>
        <dd>Lecture / pause (J recule d’une seconde, L lit)</dd>
        <dt>← / →</dt>
        <dd>Image précédente / suivante</dd>
        <dt>S · F</dt>
        <dd>Couper · arrêt sur image</dd>
        <dt>Q · W</dt>
        <dd>Rogner le passage avant · après la tête de lecture</dd>
        <dt>Maj / Ctrl + clic, glisser dans le vide</dt>
        <dd>Sélection multiple (rectangle)</dd>
        <dt>Suppr</dt>
        <dd>Supprimer la sélection (Maj+Suppr : segment sans décalage)</dd>
        <dt>Ctrl+C · Ctrl+V · Ctrl+D</dt>
        <dd>Copier · coller à la tête de lecture · dupliquer</dd>
        <dt>Alt+↑ / Alt+↓</dt>
        <dd>Avancer / reculer un calque</dd>
        <dt>Ctrl+Z · Ctrl+Maj+Z</dt>
        <dd>Annuler · rétablir</dd>
        <dt>+ / −</dt>
        <dd>Zoom de la timeline</dd>
        <dt>Échap</dt>
        <dd>Tout désélectionner</dd>
      </dl>
    </details>
  );
}

/** Rendu FFmpeg (aperçu et export), depuis la version enregistrée : menu « Exporter ». */
function EditorRender({
  projectId,
  editable,
  saving,
}: {
  projectId: string;
  editable: boolean;
  saving: boolean;
}) {
  const [row, setRow] = useState<RenderRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!row || !['queued', 'running', 'finalizing'].includes(row.status)) return;
    const h = setInterval(() => {
      void clipsApi
        .render(row.id)
        .then((v) => setRow(v.render))
        .catch(() => {});
    }, 1000);
    return () => clearInterval(h);
  }, [row]);
  const request = async (kind: 'preview' | 'final') => {
    setError(null);
    try {
      setRow((await clipsApi.requestRender(projectId, { requestId: uuid(), kind })).render);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <details className="ed-menu ed-export" data-testid="export-menu">
      <summary className="primary">Exporter</summary>
      <section className="ed-pop editor-render" aria-label="Rendu">
        <h3>Rendu FFmpeg</h3>
        <p className="small muted">
          Le rendu part de la dernière version enregistrée ; il fait foi pour l’export.
        </p>
        <button
          type="button"
          disabled={!editable || saving}
          onClick={() => void request('preview')}
        >
          Aperçu FFmpeg
        </button>{' '}
        <button type="button" disabled={!editable || saving} onClick={() => void request('final')}>
          Exporter
        </button>
        {error && <p className="error">{error}</p>}
        {row && (
          <p className="small" data-testid="render-status">
            {row.kind === 'final' ? 'Export' : 'Aperçu'} : {row.status}
            {row.errorMessage ? ` — ${row.errorMessage}` : ''}
          </p>
        )}
        {row?.status === 'succeeded' && (
          <>
            {/* Le rendu est enregistré sur le disque : rien ne se télécharge tout seul. */}
            <p className="small" data-testid="render-download">
              <a href={clipsApi.downloadUrl(row.id)} download>
                Télécharger le MP4
              </a>
              {row.srtRelPath && (
                <>
                  {' · '}
                  <a href={clipsApi.srtUrl(row.id)} download>
                    sous-titres (.srt)
                  </a>
                </>
              )}
            </p>
            {row.outputRelPath && (
              <p className="small muted" data-testid="render-path">
                Enregistré aussi sur cet ordinateur : <code>storage/{row.outputRelPath}</code>
              </p>
            )}
            <video controls src={clipsApi.videoUrl(row.id)} width={270} />
          </>
        )}
      </section>
    </details>
  );
}
