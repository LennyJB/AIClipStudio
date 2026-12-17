/**
 * Timeline de l'éditeur (docs/plan-etape-7.md §4) : éléments en DOM (accessibles, testables),
 * formes d'onde et vignettes dessinées. Un geste au pointeur = UNE opération envoyée au
 * relâchement (fusion du glissement) ; pendant le glissement, seul un aperçu local bouge.
 *
 * Pistes : Vidéo (segments, vides hachurés, arrêts sur image marqués, vignettes masquées),
 * Calques, Sous-titres, Effets, une piste par source audio (forme d'onde, gain, désactivation ;
 * une seule piste « Tout » pour un enregistrement à piste unique), Effets sonores.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import {
  EFFECT_CATALOG,
  editToSource,
  placeSegments,
  segmentsV2,
  totalEditDuration,
  type ClipProjectV2,
  type EditMs,
  type Timing,
} from '@acs/timeline';
import type { EditorDocument, EditorMedia, EditorTexts } from '../api';
import { moveGesture, retimeCaption, trimGesture, type Gesture } from '../actions';
import {
  itemEdges,
  itemEntity,
  itemSpan,
  moveItems,
  toItemRef,
  toSelection,
  trimItem,
  type ItemRef,
} from '../items';
import {
  moveTargetIndex,
  msToPx,
  pxToMs,
  snap,
  snapTargets,
  timingRanges,
  trimFields,
} from '../timeline-math';
import { sameSelection, type Selection, type UiStore } from '../ui-store';
import { isToolDrag, readToolPayload, type DropTarget, type ToolPayload } from '../tools/dnd';
import type { LibraryState } from '../../library/useLibrary';
import {
  parseWaveform,
  waveformPeak,
  type EditorMediaSession,
  type Waveform,
} from '../player/media';

const ROLE_LABELS: Record<string, string> = {
  mic: 'Micro',
  discord: 'Discord',
  game: 'Jeu',
  mix: 'Tout',
  unknown: 'Tout',
};

type Drag =
  | { kind: 'trim'; id: string; edge: 'start' | 'end'; x0: number; dx: number }
  | { kind: 'move'; id: string; x0: number; dx: number }
  | { kind: 'caption'; id: string; edge: 'start' | 'end'; x0: number; dx: number }
  | {
      kind: 'item';
      /** Éléments déplacés ensemble (multi-sélection) ; rognage : l'élément saisi seul. */
      refs: ItemRef[];
      primary: ItemRef;
      edge: 'start' | 'end' | 'body';
      x0: number;
      dx: number;
    }
  | {
      kind: 'marquee';
      x0: number;
      y0: number;
      x1: number;
      y1: number;
      additive: boolean;
      /** Coin de la zone des pistes (écran) au début du geste : repère du rectangle affiché. */
      bx: number;
      by: number;
    }
  | { kind: 'scrub' };

/** Clé DOM d'un élément (rectangle de sélection). */
const itemKey = (r: ItemRef) => `${r.kind}:${r.id}`;

interface Props {
  doc: ClipProjectV2;
  server: EditorDocument;
  ui: UiStore;
  editable: boolean;
  media: EditorMedia | null;
  session: EditorMediaSession | null;
  /** Textes affichés (pseudonymisés) du serveur : seuls textes montrés dans la timeline. */
  texts: EditorTexts | null;
  onGesture: (g: Gesture) => void;
  /** Dépôt d'un outil du panneau gauche (glisser-déposer) à un instant, sur un passage. */
  onDropTool?: ((payload: ToolPayload, target: DropTarget) => void) | undefined;
  library?: Pick<LibraryState, 'assets'> | undefined;
}

const asTiming = (t: unknown) => t as Timing;

export function Timeline({
  doc,
  server,
  ui,
  editable,
  media,
  session,
  texts,
  onGesture,
  onDropTool,
  library,
}: Props) {
  const assetName = (id: string | null) =>
    (id && library?.assets?.find((a) => a.id === id)?.displayName) || null;
  const assetMissing = (id: string | null) =>
    !!id && !!library?.assets && library.assets.find((a) => a.id === id)?.status !== 'ok';
  const pxPerSec = useStore(ui, (s) => s.pxPerSec);
  const playhead = useStore(ui, (s) => s.playheadMs);
  const selection = useStore(ui, (s) => s.selection);
  const multi = useStore(ui, (s) => s.multi);
  const snapping = useStore(ui, (s) => s.snapping);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [snapAt, setSnapAt] = useState<number | null>(null);
  /** Survol d'un dépôt : instant visé (ligne d'aperçu). */
  const [dropAt, setDropAt] = useState<number | null>(null);
  const segs = segmentsV2(doc.segments);
  const placed = placeSegments(segs);
  const total = totalEditDuration(segs);
  const width = Math.max(400, msToPx(total, pxPerSec) + 40);
  const targets = useMemo(() => snapTargets(doc, playhead), [doc, playhead]);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const [sprite, setSprite] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (media?.thumbnails && session)
      void session.url(media.thumbnails.id).then((u) => alive && setSprite(u));
    return () => {
      alive = false;
    };
  }, [media?.thumbnails, session]);

  const xToMs = (clientX: number) => {
    const r = rootRef.current?.getBoundingClientRect();
    return Math.max(0, Math.min(total, pxToMs(clientX - (r?.left ?? 0), pxPerSec)));
  };

  const select = (s: Selection) => ui.getState().select(s);

  /** Fin d'un geste : une opération (aimantation comprise), jamais pendant le glissement. */
  const finish = (d: Drag) => {
    setSnapAt(null);
    if (d.kind === 'scrub') return;
    if (d.kind === 'marquee') {
      finishMarquee(d);
      return;
    }
    const deltaMs = pxToMs(d.dx, pxPerSec);
    if (Math.abs(d.dx) < 2) return;
    try {
      if (d.kind === 'trim') {
        const p = placed.find((x) => x.segment.id === d.id)!;
        const edgeMs = (d.edge === 'start' ? p.editStartMs : p.editEndMs) + deltaMs;
        const snapped = snap(
          edgeMs,
          targets.filter((t) => t.ms !== (d.edge === 'start' ? p.editStartMs : p.editEndMs)),
          pxPerSec,
          snapping,
        );
        const fields = trimFields(
          p.segment as never,
          d.edge,
          snapped.ms - (d.edge === 'start' ? p.editStartMs : p.editEndMs),
          doc.source.editWindow,
        );
        if (fields) onGesture(trimGesture(doc, d.id, fields));
      } else if (d.kind === 'move') {
        const p = placed.find((x) => x.segment.id === d.id)!;
        const to = moveTargetIndex(doc, d.id, (p.editStartMs + p.editEndMs) / 2 + deltaMs);
        if (to !== doc.segments.findIndex((s) => s.id === d.id))
          onGesture(moveGesture(doc, d.id, to));
      } else if (d.kind === 'caption') {
        const it = doc.captions.items.find((x) => x.id === d.id)!;
        const ov = doc.captions.overrides.find((x) => x.id === d.id);
        const a = ov?.srcStartMs ?? it.srcStartMs;
        const b = ov?.srcEndMs ?? it.srcEndMs;
        onGesture(
          retimeCaption(
            doc,
            d.id,
            d.edge === 'start' ? a + deltaMs : a,
            d.edge === 'end' ? b + deltaMs : b,
          ),
        );
      } else if (d.kind === 'item') {
        const delta = itemSnap(d, deltaMs).deltaMs;
        if (d.edge === 'body') onGesture(moveItems(doc, d.refs, delta));
        else onGesture(trimItem(doc, d.primary, d.edge, delta));
      }
    } catch (err) {
      // Geste invalide : rien n'est envoyé (l'état reste celui d'avant).
      void err;
    }
  };

  /**
   * Aimantation d'un élément glissé : le bord saisi (début pour un déplacement, sinon le bord
   * rogné) s'aimante à la tête de lecture, aux segments, aux mots, aux sous-titres et aux bords
   * des AUTRES éléments ; pour un déplacement, la fin aussi si le début n'a rien trouvé.
   */
  const itemSnap = (d: Extract<Drag, { kind: 'item' }>, deltaMs: number) => {
    const it = itemEntity(doc, d.primary);
    const span = it && itemSpan(doc, it.timing);
    if (!span) return { deltaMs, at: null as number | null };
    const all = [
      ...targets,
      ...itemEdges(doc, d.refs).map((ms) => ({ ms, kind: 'segment' as const })),
    ];
    const edges =
      d.edge === 'start'
        ? [span.startMs]
        : d.edge === 'end'
          ? [span.endMs]
          : [span.startMs, span.endMs];
    for (const edge of edges) {
      const s2 = snap(edge + deltaMs, all, pxPerSec, snapping);
      if (s2.target) return { deltaMs: s2.ms - edge, at: s2.ms };
    }
    return { deltaMs, at: null };
  };

  /** Rectangle de sélection : tous les éléments qu'il touche (Maj : ajoutés à la sélection). */
  const finishMarquee = (d: Extract<Drag, { kind: 'marquee' }>) => {
    const x0 = Math.min(d.x0, d.x1);
    const x1 = Math.max(d.x0, d.x1);
    const y0 = Math.min(d.y0, d.y1);
    const y1 = Math.max(d.y0, d.y1);
    if (x1 - x0 < 4 && y1 - y0 < 4) {
      // Simple clic dans le vide : la tête de lecture s'y place, la sélection est vidée.
      ui.getState().setPlayhead(xToMs(d.x0));
      if (!d.additive) ui.getState().select(null);
      return;
    }
    const hit: Selection[] = [];
    for (const el of rootRef.current?.querySelectorAll<HTMLElement>('[data-item]') ?? []) {
      const r = el.getBoundingClientRect();
      if (r.right < x0 || r.left > x1 || r.bottom < y0 || r.top > y1) continue;
      const [kind, id] = (el.dataset['item'] ?? '').split(':') as [ItemRef['kind'], string];
      const sel = toSelection({ kind, id });
      if (!hit.some((h) => sameSelection(h, sel))) hit.push(sel);
    }
    const base = d.additive ? ui.getState().multi : [];
    ui.getState().selectMany([
      ...base.filter((b) => !hit.some((h) => sameSelection(h, b))),
      ...hit,
    ]);
  };

  /** Pointeur sur un élément : Maj / Ctrl ⇒ ajout ou retrait de la sélection ; sinon saisie. */
  const grabItem = (e: React.PointerEvent, ref: ItemRef, edge: 'start' | 'end' | 'body') => {
    const sel = toSelection(ref);
    e.stopPropagation();
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      ui.getState().toggle(sel);
      return;
    }
    const st = ui.getState();
    const inGroup = st.multi.length > 1 && st.multi.some((m) => sameSelection(m, sel));
    if (!inGroup) st.select(sel);
    else if (!st.selection || !sameSelection(st.selection, sel)) {
      // Garde le groupe ; seul l'élément montré dans l'inspecteur change.
      ui.setState({ selection: sel });
    }
    const group = inGroup
      ? st.multi.map((m) => toItemRef(doc, m)).filter((x): x is ItemRef => x !== null)
      : [ref];
    start(e, {
      kind: 'item',
      refs: edge === 'body' ? group : [ref],
      primary: ref,
      edge,
      x0: e.clientX,
      dx: 0,
    });
  };

  /** Décalage d'aperçu (pixels) d'un élément pendant un glissement. */
  const itemGhost = (ref: ItemRef): { dl: number; dw: number } => {
    if (drag?.kind !== 'item') return { dl: 0, dw: 0 };
    const mine = drag.refs.some((r) => r.kind === ref.kind && r.id === ref.id);
    if (!mine) return { dl: 0, dw: 0 };
    if (drag.edge === 'body') return { dl: drag.dx, dw: 0 };
    if (drag.edge === 'start') return { dl: drag.dx, dw: -drag.dx };
    return { dl: 0, dw: drag.dx };
  };

  /** Élément de piste (calque, vidéo, effet, effet sonore, sous-titre ajouté). */
  const itemBox = (
    ref: ItemRef,
    r: { editStartMs: number; editEndMs: number },
    k: number,
    o: { className: string; label: React.ReactNode; testId?: string; title?: string | undefined },
  ) => {
    const g = itemGhost(ref);
    const sel = toSelection(ref);
    const selected = multi.some((m) => sameSelection(m, sel));
    return (
      <div
        key={`${ref.id}-${k}`}
        role="button"
        tabIndex={0}
        title={o.title}
        data-testid={o.testId}
        data-item={itemKey(ref)}
        aria-pressed={selected}
        className={`tl-item ${o.className}${selected ? ' selected' : ''}`}
        style={{
          left: msToPx(r.editStartMs, pxPerSec) + g.dl,
          width: Math.max(4, msToPx(r.editEndMs - r.editStartMs, pxPerSec) + g.dw),
        }}
        onPointerDown={(e) => grabItem(e, ref, 'body')}
      >
        <span className="tl-text">{o.label}</span>
        {editable && (
          <>
            <span
              className="tl-handle start"
              aria-label="Rogner le début"
              onPointerDown={(e) => grabItem(e, ref, 'start')}
            />
            <span
              className="tl-handle end"
              aria-label="Rogner la fin"
              onPointerDown={(e) => grabItem(e, ref, 'end')}
            />
          </>
        )}
      </div>
    );
  };

  const start = (e: React.PointerEvent, d: Drag) => {
    if (d.kind !== 'scrub' && d.kind !== 'marquee' && !editable) return;
    e.stopPropagation();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    setDrag(d);
    if (d.kind === 'scrub') ui.getState().setPlayhead(xToMs(e.clientX));
  };
  const onMove = (e: React.PointerEvent) => {
    if (!drag) return;
    if (drag.kind === 'scrub') {
      ui.getState().setPlayhead(
        snap(
          xToMs(e.clientX),
          targets.filter((t) => t.kind !== 'playhead'),
          pxPerSec,
          snapping,
        ).ms,
      );
      return;
    }
    if (drag.kind === 'marquee') {
      setDrag({ ...drag, x1: e.clientX, y1: e.clientY });
      return;
    }
    const dx = e.clientX - drag.x0;
    setDrag({ ...drag, dx });
    if (drag.kind === 'item') setSnapAt(itemSnap(drag, pxToMs(dx, pxPerSec)).at);
    if (drag.kind === 'trim') {
      const p = placed.find((x) => x.segment.id === drag.id);
      if (p) {
        const edge = drag.edge === 'start' ? p.editStartMs : p.editEndMs;
        const s = snap(
          edge + pxToMs(dx, pxPerSec),
          targets.filter((t) => t.ms !== edge),
          pxPerSec,
          snapping,
        );
        setSnapAt(s.target ? s.ms : null);
      }
    }
  };
  const onUp = () => {
    if (drag) finish(drag);
    setDrag(null);
  };

  const ghost = (id: string, kind: Drag['kind']) =>
    drag && 'id' in drag && drag.id === id && drag.kind === kind ? drag : null;

  const isSel = (k: Selection['kind'], id: string) =>
    (selection !== null && selection.kind === k && 'id' in selection && selection.id === id) ||
    multi.some((m) => m.kind === k && 'id' in m && m.id === id);
  const marquee = drag?.kind === 'marquee' ? drag : null;

  const tracksByRole = doc.audio.tracks;
  const single = server.recording.audioTracks.length === 1;

  return (
    <div className="timeline" onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}>
      <div className="timeline-labels">
        <div className="tl-label tl-ruler-label">Temps</div>
        <div className="tl-label">Vidéo</div>
        <div className="tl-label">Calques</div>
        <div className="tl-label">Vidéos</div>
        <div className="tl-label">Sous-titres</div>
        <div className="tl-label">Effets</div>
        {tracksByRole.map((t) => (
          <div className="tl-label" key={t.audioIndex}>
            {ROLE_LABELS[t.role] ?? t.role}
            {single && <span className="small muted"> (piste unique)</span>}
          </div>
        ))}
        <div className="tl-label">Effets sonores</div>
      </div>
      <div className="timeline-scroll">
        <div
          className="timeline-body"
          ref={rootRef}
          style={{ width }}
          onDragOver={(e) => {
            if (!onDropTool || !editable || !isToolDrag(e)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            setDropAt(xToMs(e.clientX));
          }}
          onDragLeave={() => setDropAt(null)}
          onDrop={(e) => {
            setDropAt(null);
            const payload = readToolPayload(e);
            if (!payload || !onDropTool) return;
            e.preventDefault();
            const seg = (e.target as HTMLElement).closest<HTMLElement>('[data-segment-id]');
            onDropTool(payload, {
              atMs: xToMs(e.clientX),
              segmentId: seg?.dataset['segmentId'],
            });
          }}
          onPointerDown={(e) => {
            // Zone VIDE de la timeline (pas sur un élément) : glisser trace un rectangle de
            // sélection ; un simple clic y place la tête de lecture.
            const t = e.target as HTMLElement;
            if (t === e.currentTarget || t.classList.contains('tl-row'))
              start(e, {
                kind: 'marquee',
                x0: e.clientX,
                y0: e.clientY,
                x1: e.clientX,
                y1: e.clientY,
                additive: e.shiftKey || e.ctrlKey || e.metaKey,
                bx: e.currentTarget.getBoundingClientRect().left,
                by: e.currentTarget.getBoundingClientRect().top,
              });
          }}
        >
          <div
            className="tl-row tl-ruler"
            data-testid="ruler"
            onPointerDown={(e) => start(e, { kind: 'scrub' })}
          >
            {/* Poignée de la tête de lecture, DANS la règle : se saisit et se fait glisser. */}
            <div
              className="tl-playhead-handle"
              style={{ left: msToPx(playhead, pxPerSec) }}
              data-testid="tl-playhead-handle"
              role="slider"
              aria-label="Tête de lecture"
              aria-valuemin={0}
              aria-valuemax={Math.round(total)}
              aria-valuenow={Math.round(playhead)}
              onPointerDown={(e) => start(e, { kind: 'scrub' })}
            />
            {Array.from({ length: Math.ceil(total / 1000) + 1 }, (_, s) => (
              <span key={s} className="tl-tick" style={{ left: msToPx(s * 1000, pxPerSec) }}>
                {s % 5 === 0 ? `${s}s` : ''}
              </span>
            ))}
          </div>

          <div className="tl-row" aria-label="Piste vidéo">
            {placed.map((p, i) => {
              const s = p.segment;
              const g = ghost(s.id, 'trim') as Extract<Drag, { kind: 'trim' }> | null;
              const mv = ghost(s.id, 'move') as Extract<Drag, { kind: 'move' }> | null;
              let left = msToPx(p.editStartMs, pxPerSec);
              let w = msToPx(p.editEndMs - p.editStartMs, pxPerSec);
              if (g?.edge === 'start') {
                left += g.dx;
                w -= g.dx;
              } else if (g?.edge === 'end') w += g.dx;
              const label =
                s.kind === 'gap'
                  ? 'Vide'
                  : s.kind === 'freeze'
                    ? 'Arrêt sur image'
                    : `Segment ${i + 1}`;
              return (
                <div
                  key={s.id}
                  role="button"
                  tabIndex={0}
                  data-testid={`segment-${s.id}`}
                  data-segment-id={s.kind === 'gap' ? undefined : s.id}
                  data-kind={s.kind}
                  aria-label={`${label}, ${((p.editEndMs - p.editStartMs) / 1000).toFixed(2)} s`}
                  aria-pressed={isSel('segment', s.id)}
                  className={`tl-item tl-seg tl-${s.kind}${isSel('segment', s.id) ? ' selected' : ''}`}
                  style={{
                    left,
                    width: Math.max(4, w),
                    transform: mv ? `translateX(${mv.dx}px)` : undefined,
                  }}
                  onPointerDown={(e) => {
                    select({ kind: 'segment', id: s.id });
                    start(e, { kind: 'move', id: s.id, x0: e.clientX, dx: 0 });
                  }}
                >
                  {s.kind === 'source' && sprite && media?.thumbnails?.layout && (
                    <Thumbs
                      sprite={sprite}
                      layout={media.thumbnails.layout}
                      srcStartMs={s.srcStartMs}
                      srcEndMs={s.srcEndMs}
                      width={w}
                    />
                  )}
                  {s.kind !== 'gap' && s.transitionIn && i > 0 && (
                    <span
                      className="tl-transition"
                      data-testid={`transition-${s.id}`}
                      title={`Transition : ${s.transitionIn.durMs} ms`}
                      style={{
                        width: msToPx(
                          Math.max(0, placed[i - 1]!.editEndMs - p.editStartMs),
                          pxPerSec,
                        ),
                      }}
                    />
                  )}
                  <span className="tl-text">
                    {s.kind === 'freeze' ? '❄ figé' : s.kind === 'gap' ? 'vide' : ''}
                    {s.kind === 'source' && s.speed !== 1 && (
                      <span className="tl-speed" data-testid={`speed-${s.id}`}>
                        {String(s.speed).replace('.', ',')}×
                      </span>
                    )}
                    {(() => {
                      const raw = doc.segments[i];
                      return raw && raw.kind !== 'gap' && raw.color;
                    })() && (
                      <span className="tl-badge" title="Couleur propre au passage">
                        ◐
                      </span>
                    )}
                  </span>
                  {editable && (
                    <>
                      <span
                        className="tl-handle start"
                        aria-label="Rogner le début"
                        onPointerDown={(e) =>
                          start(e, { kind: 'trim', id: s.id, edge: 'start', x0: e.clientX, dx: 0 })
                        }
                      />
                      <span
                        className="tl-handle end"
                        aria-label="Rogner la fin"
                        data-testid={`trim-end-${s.id}`}
                        onPointerDown={(e) =>
                          start(e, { kind: 'trim', id: s.id, edge: 'end', x0: e.clientX, dx: 0 })
                        }
                      />
                    </>
                  )}
                </div>
              );
            })}
          </div>

          <div className="tl-row" aria-label="Piste des calques">
            {doc.overlays.flatMap((o) =>
              timingRanges(doc, asTiming(o.timing)).map((r, k) =>
                itemBox({ kind: 'overlay', id: o.id }, r, k, {
                  className: `tl-overlay${assetMissing(o.assetId) ? ' missing' : ''}`,
                  testId: `tl-overlay-${o.id}`,
                  label:
                    o.kind === 'text'
                      ? `T ${o.text ?? ''}`
                      : `${o.kind === 'meme' ? 'Mème' : 'Image'} ${assetName(o.assetId) ?? ''}${assetMissing(o.assetId) ? ' (manquant)' : ''}`,
                }),
              ),
            )}
          </div>

          <div className="tl-row" aria-label="Piste des vidéos en calques">
            {(doc.videos ?? []).flatMap((v) =>
              timingRanges(doc, asTiming(v.timing)).map((r, k) =>
                itemBox({ kind: 'video', id: v.id }, r, k, {
                  className: `tl-video${assetMissing(v.assetId) ? ' missing' : ''}`,
                  testId: 'tl-video',
                  label: `▶ ${assetName(v.assetId) ?? 'vidéo'}${v.muted ? ' 🔇' : ''}${assetMissing(v.assetId) ? ' (manquante)' : ''}`,
                }),
              ),
            )}
          </div>

          <div className="tl-row" aria-label="Piste des sous-titres">
            {doc.captions.items
              // Sources choisies ET autorisées aujourd'hui : une voix non autorisée n'apparaît pas.
              .filter(
                (it) =>
                  doc.captions.sources.includes(it.speakerRole) &&
                  server.audio.captionRoles.includes(it.speakerRole),
              )
              .map((it) => {
                const ov = doc.captions.overrides.find((x) => x.id === it.id);
                const g = ghost(it.id, 'caption') as Extract<Drag, { kind: 'caption' }> | null;
                const ranges = timingRanges(doc, {
                  anchor: 'source',
                  srcStartMs: (ov?.srcStartMs ?? it.srcStartMs) as never,
                  srcEndMs: (ov?.srcEndMs ?? it.srcEndMs) as never,
                });
                return ranges.map((r, k) => {
                  let left = msToPx(r.editStartMs, pxPerSec);
                  let w = msToPx(r.editEndMs - r.editStartMs, pxPerSec);
                  if (g?.edge === 'start') {
                    left += g.dx;
                    w -= g.dx;
                  } else if (g?.edge === 'end') w += g.dx;
                  return (
                    <div
                      key={`${it.id}-${k}`}
                      role="button"
                      tabIndex={0}
                      data-testid={`caption-${it.id}`}
                      className={`tl-item tl-caption role-${it.speakerRole}${r.frozen ? ' frozen' : ''}${isSel('caption', it.id) ? ' selected' : ''}`}
                      style={{ left, width: Math.max(4, w) }}
                      onPointerDown={() => select({ kind: 'caption', id: it.id })}
                    >
                      <span className="tl-text">
                        {texts?.items.find((x) => x.itemId === it.id)?.text ?? '…'}
                      </span>
                      {editable && (
                        <>
                          <span
                            className="tl-handle start"
                            onPointerDown={(e) =>
                              start(e, {
                                kind: 'caption',
                                id: it.id,
                                edge: 'start',
                                x0: e.clientX,
                                dx: 0,
                              })
                            }
                          />
                          <span
                            className="tl-handle end"
                            onPointerDown={(e) =>
                              start(e, {
                                kind: 'caption',
                                id: it.id,
                                edge: 'end',
                                x0: e.clientX,
                                dx: 0,
                              })
                            }
                          />
                        </>
                      )}
                    </div>
                  );
                });
              })}
            {doc.captions.manual.flatMap((m) =>
              timingRanges(doc, {
                anchor: 'source',
                srcStartMs: m.srcStartMs as never,
                srcEndMs: m.srcEndMs as never,
              }).map((r, k) =>
                itemBox({ kind: 'manual', id: m.id }, r, k, {
                  className: 'tl-caption manual',
                  testId: `manual-${m.id}`,
                  label: `✎ ${texts?.manual[m.id] ?? '…'}`,
                }),
              ),
            )}
          </div>

          <div className="tl-row" aria-label="Piste des effets">
            {doc.effects.flatMap((e) =>
              timingRanges(doc, asTiming(e.timing)).map((r, k) => {
                const def = EFFECT_CATALOG[e.type];
                return itemBox({ kind: 'effect', id: e.id }, r, k, {
                  className: `tl-effect ${def.category}${e.enabled ? '' : ' disabled'}`,
                  testId: `effect-${e.id}`,
                  title: def.hint,
                  label: def.label,
                });
              }),
            )}
          </div>

          {tracksByRole.map((t) => {
            const allowed = server.audio.selected.some((x) => x.audioIndex === t.audioIndex);
            const wf = media?.waveforms.find((w) => w.audioIndex === t.audioIndex);
            const stem = media?.audio.find((a) => a.audioIndex === t.audioIndex);
            return (
              <div
                key={t.audioIndex}
                className={`tl-row tl-audio${t.enabled && allowed ? '' : ' muted-track'}`}
                aria-label={`Piste audio ${ROLE_LABELS[t.role] ?? t.role}`}
                onPointerDown={() => select({ kind: 'track', audioIndex: t.audioIndex })}
              >
                {allowed && t.enabled && wf && stem && session ? (
                  <WaveformCanvas
                    doc={doc}
                    session={session}
                    derivativeId={wf.id}
                    stemStartMs={stem.srcStartMs ?? 0}
                    width={width}
                    pxPerSec={pxPerSec}
                  />
                ) : (
                  <span className="tl-text small muted">
                    {!allowed
                      ? 'non autorisée à l’export : jamais lue'
                      : !t.enabled
                        ? 'désactivée'
                        : 'préparation…'}
                  </span>
                )}
              </div>
            );
          })}
          <div className="tl-row" aria-label="Piste des effets sonores">
            {doc.audio.sfx.flatMap((x) =>
              timingRanges(doc, asTiming(x.timing)).map((r, k) =>
                itemBox({ kind: 'sfx', id: x.id }, r, k, {
                  className: `tl-sfx${assetMissing(x.assetId) ? ' missing' : ''}${doc.audio.silent ? ' muted' : ''}`,
                  testId: 'tl-sfx',
                  label: `♪ ${assetName(x.assetId) ?? 'son'}${assetMissing(x.assetId) ? ' (manquant)' : ''}`,
                }),
              ),
            )}
          </div>

          <div
            className="tl-playhead"
            style={{ left: msToPx(playhead, pxPerSec) }}
            data-testid="tl-playhead"
          />
          {snapAt !== null && (
            <div className="tl-snap" style={{ left: msToPx(snapAt, pxPerSec) }} />
          )}
          {dropAt !== null && (
            <div
              className="tl-drop"
              data-testid="tl-drop"
              style={{ left: msToPx(dropAt, pxPerSec) }}
            />
          )}
          {marquee && (
            <div
              className="tl-marquee"
              data-testid="tl-marquee"
              style={{
                left: Math.min(marquee.x0, marquee.x1) - marquee.bx,
                top: Math.min(marquee.y0, marquee.y1) - marquee.by,
                width: Math.abs(marquee.x1 - marquee.x0),
                height: Math.abs(marquee.y1 - marquee.y0),
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/** Vignettes masquées (planche produite depuis l'image masquée) d'un segment source. */
function Thumbs(props: {
  sprite: string;
  layout: NonNullable<NonNullable<EditorMedia['thumbnails']>['layout']>;
  srcStartMs: number;
  srcEndMs: number;
  width: number;
}) {
  const { layout: l, sprite } = props;
  const h = 40;
  const k = h / l.tileHeight;
  const tw = l.tileWidth * k;
  const n = Math.max(1, Math.floor(props.width / tw));
  return (
    <span className="tl-thumbs" aria-hidden="true">
      {Array.from({ length: n }, (_, i) => {
        const at = props.srcStartMs + ((props.srcEndMs - props.srcStartMs) * (i + 0.5)) / n;
        const idx = Math.min(
          l.count - 1,
          Math.max(0, Math.floor((at - l.windowStartMs) / l.intervalMs)),
        );
        const col = idx % l.columns;
        const row = Math.floor(idx / l.columns);
        return (
          <span
            key={i}
            style={{
              left: i * tw,
              width: tw,
              height: h,
              backgroundImage: `url(${sprite})`,
              backgroundSize: `${l.columns * tw}px ${l.rows * h}px`,
              backgroundPosition: `${-col * tw}px ${-row * h}px`,
            }}
          />
        );
      })}
    </span>
  );
}

/** Forme d'onde d'une piste en temps MONTAGE : rien pendant un arrêt sur image ni un vide. */
function WaveformCanvas(props: {
  doc: ClipProjectV2;
  session: EditorMediaSession;
  derivativeId: string;
  stemStartMs: number;
  width: number;
  pxPerSec: number;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const [wf, setWf] = useState<Waveform | null>(null);
  useEffect(() => {
    let alive = true;
    void props.session
      .url(props.derivativeId)
      .then((u) => fetch(u))
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('forme d’onde'))))
      .then((b) => alive && setWf(parseWaveform(b)))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [props.session, props.derivativeId]);
  useEffect(() => {
    const c = ref.current;
    const ctx = c?.getContext('2d');
    if (!c || !ctx || !wf) return;
    const h = c.height;
    ctx.clearRect(0, 0, c.width, h);
    ctx.fillStyle = '#4a7bd0';
    const segs = segmentsV2(props.doc.segments);
    const msPerPx = 1000 / props.pxPerSec;
    for (let x = 0; x < c.width; x++) {
      const t = x * msPerPx;
      const p = editToSource(segs, t as EditMs);
      if (p?.kind !== 'source' || p.frozen) continue;
      const a = p.srcMs - props.stemStartMs;
      const peak = waveformPeak(wf, a, a + msPerPx);
      const bar = Math.max(1, peak * h);
      ctx.fillRect(x, (h - bar) / 2, 1, bar);
    }
  }, [wf, props.doc, props.pxPerSec, props.width, props.stemStartMs]);
  return <canvas ref={ref} width={Math.ceil(props.width)} height={40} className="tl-wave" />;
}
