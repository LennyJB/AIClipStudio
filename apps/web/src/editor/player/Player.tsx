/**
 * Lecteur de l'éditeur (docs/plan-etape-7.md §5.3) : horloge maître audio, double tampon vidéo,
 * composition canvas depuis la scène partagée (aplats compris), Web Audio limité aux pistes
 * autorisées. « Image exacte » : image FFmpeg de l'export au même instant (elle fait foi).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import {
  captionLinesV2,
  dbToGain,
  effectiveCaptionItems,
  editToSource,
  imageOverlayPlacements,
  placeSegments,
  resolvedEffects,
  sceneAt,
  segmentsV2,
  sourceRangeToEditRanges,
  textOverlayLines,
  totalEditDuration,
  videoOverlayPlacements,
  zoomFactorAt,
  type CaptionRole,
  type ClipProjectV2,
  type DisplayCaptionLike,
  type EditMs,
  type SourceMs,
  type VideoOverlayPlacement,
} from '@acs/timeline';
import { libraryApi } from '../../library/api';
import type { LibraryState } from '../../library/useLibrary';
import { editorApi, type EditorDocument, type EditorMedia, type EditorTexts } from '../api';
import type { UiStore } from '../ui-store';
import { AudioEngine, type LoadedStem } from './audio-engine';
import { PlaybackClock, VideoSync, DRIFT_THRESHOLD_S } from './clock';
import { colorFilterId, colorMatrix, documentColors } from './color';
import { Compositor, type CanvasLike } from './compositor';
import type { EditorMediaSession } from './media';

/** Taille du canvas : celle de l'aperçu FFmpeg (540 × 960), même géométrie. */
export const PREVIEW_SIZE = { width: 540, height: 960 } as const;

/**
 * Sous-titres affichés : textes du SERVEUR (pseudonymisés) ; positions recalculées sur le montage
 * affiché (gestes en attente compris). Un item sans texte du serveur n'est pas affiché.
 */
export function previewCaptions(
  doc: ClipProjectV2,
  texts: EditorTexts | null,
  allowed: readonly CaptionRole[],
) {
  if (!texts) return [];
  const segments = segmentsV2(doc.segments);
  const byId = new Map(texts.items.map((i) => [i.itemId, i]));
  const display: DisplayCaptionLike[] = [];
  // Horaires EFFECTIFS (réglage compris), comme la timeline et l'export.
  for (const item of effectiveCaptionItems(doc)) {
    const t = byId.get(item.id);
    if (!t) continue;
    const editRanges = sourceRangeToEditRanges(
      segments,
      item.srcStartMs as SourceMs,
      item.srcEndMs as SourceMs,
    ).map((r) => ({ editStartMs: r.editStartMs, editEndMs: r.editEndMs }));
    if (editRanges.length) display.push({ ...t, editRanges });
  }
  const manual = Object.fromEntries(
    doc.captions.manual
      .filter((m) => texts.manual[m.id] !== undefined)
      .map((m) => [m.id, texts.manual[m.id]!]),
  );
  const shown = {
    ...doc,
    captions: { ...doc.captions, manual: doc.captions.manual.filter((m) => manual[m.id]) },
  };
  const roles = doc.captions.sources.filter((r) => allowed.includes(r));
  return captionLinesV2(shown, display, manual, {
    roles,
    emphasis: resolvedEffects(doc).some((e) => e.type === 'caption_emphasis'),
  });
}

export function previewOverlays(doc: ClipProjectV2, texts: EditorTexts | null) {
  if (!texts) return [];
  const shown = {
    ...doc,
    overlays: doc.overlays.filter((o) => o.kind === 'text' && texts.overlays[o.id]),
  };
  return textOverlayLines(shown, texts.overlays);
}

/** Clé de chargement des pistes : médias préparés ET pistes autorisées au moment du chargement. */
const stemsKey = (media: EditorMedia | null, allowed: readonly number[]) =>
  media ? `${media.audio.map((a) => a.id).join(',')}|${[...allowed].sort().join(',')}` : null;

const browserTime = { now: () => performance.now() / 1000 };

/** Polices OFL servies par l'API (mêmes fichiers que libass) pour les textes du canvas. */
let fontsLoading: Promise<void> | null = null;
export function loadEditorFonts(): Promise<void> {
  if (typeof FontFace === 'undefined' || typeof document === 'undefined' || !document.fonts) {
    return Promise.resolve();
  }
  fontsLoading ??= Promise.all(
    [
      new FontFace(
        'Montserrat ExtraBold',
        `url(${editorApi.fontUrl('Montserrat-ExtraBold.ttf')})`,
        {
          weight: '800',
        },
      ),
      new FontFace('Inter', `url(${editorApi.fontUrl('Inter-Bold.ttf')})`, { weight: '700' }),
    ].map(async (f) => {
      document.fonts.add(await f.load());
    }),
  ).then(
    () => undefined,
    () => undefined,
  );
  return fontsLoading;
}

function makeCanvas(w: number, h: number): CanvasLike {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

interface Props {
  doc: ClipProjectV2;
  server: EditorDocument;
  texts: EditorTexts | null;
  media: EditorMedia | null;
  session: EditorMediaSession | null;
  ui: UiStore;
  /** Bibliothèque de médias (état des fichiers vu par le serveur) ; absente : aucun média. */
  library?: Pick<LibraryState, 'assets'> | undefined;
  /** Contenu superposé au canvas (poignées de cadrage). */
  children?: React.ReactNode;
}

/** Image d'un calque : chargée, en cours de chargement, ou manquante (signalée). */
type ImageSlot = HTMLImageElement | 'loading' | 'missing';

export function Player({ doc, server, texts, media, session, ui, library, children }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoA = useRef<HTMLVideoElement | null>(null);
  const videoB = useRef<HTMLVideoElement | null>(null);
  const compositor = useRef<Compositor | null>(null);
  const engine = useRef<AudioEngine | null>(null);
  const stems = useRef<LoadedStem[]>([]);
  const [proxyUrl, setProxyUrl] = useState<string | null>(null);
  const [exact, setExact] = useState<{ url: string; atMs: number } | null>(null);
  const [exactError, setExactError] = useState<string | null>(null);
  /** Pistes chargées pour quel couple (médias préparés, pistes autorisées) ? */
  const [stemsFor, setStemsFor] = useState<string | null>(null);
  const playing = useStore(ui, (s) => s.playing);
  const playhead = useStore(ui, (s) => s.playheadMs);
  const playingTracks = useStore(ui, (s) => s.playingTracks);
  const loadedTracks = useStore(ui, (s) => s.loadedTracks);

  const durationMs = totalEditDuration(segmentsV2(doc.segments));
  // État affiché d'après la décision ACTUELLE du serveur : une piste révoquée n'est jamais
  // comptée, même avant la nouvelle préparation des médias.
  const audible = (media?.audio ?? []).filter((a) =>
    server.audio.selected.some((t) => t.audioIndex === a.audioIndex),
  );
  const audioState: 'none' | 'loading' | 'ready' = !audible.length
    ? 'none'
    : stemsFor ===
        stemsKey(
          media,
          server.audio.selected.map((t) => t.audioIndex),
        )
      ? 'ready'
      : 'loading';
  const fps = server.recording.fps ?? 30;
  const src = useMemo(
    () => ({ width: server.recording.width ?? 1920, height: server.recording.height ?? 1080 }),
    [server.recording.width, server.recording.height],
  );
  const allowedAudio = useMemo(
    () => server.audio.selected.map((t) => t.audioIndex),
    [server.audio],
  );
  const allowedRoles = useMemo(() => [...server.audio.captionRoles], [server.audio]);
  const captions = useMemo(
    () => previewCaptions(doc, texts, allowedRoles),
    [doc, texts, allowedRoles],
  );
  const overlays = useMemo(() => previewOverlays(doc, texts), [doc, texts]);
  const imagePlacements = useMemo(() => imageOverlayPlacements(doc), [doc]);
  const assetStatus = useMemo(
    () => new Map((library?.assets ?? []).map((a) => [a.id, a.status])),
    [library?.assets],
  );
  // Vidéos importées en calques (v3) : même placement que l'export, d'après la durée connue de la
  // bibliothèque. Une vidéo de durée inconnue (bibliothèque illisible, média manquant) est
  // dessinée comme MANQUANTE sur toute sa plage demandée.
  const videoPlacements = useMemo(() => {
    const durations: Record<string, number> = {};
    for (const a of library?.assets ?? []) {
      if (a.kind === 'video' && a.status === 'ok' && a.durationMs) durations[a.id] = a.durationMs;
    }
    return videoOverlayPlacements(doc, durations);
  }, [doc, library?.assets]);
  const missingVideos = useMemo(() => {
    const placed = new Set(videoPlacements.map((p) => p.id));
    return (doc.videos ?? []).filter((v) => !placed.has(v.id));
  }, [doc.videos, videoPlacements]);
  const hasAudioById = useMemo(
    () => new Map((library?.assets ?? []).map((a) => [a.id, a.hasAudio === true])),
    [library?.assets],
  );
  const colors = useMemo(() => documentColors(doc), [doc]);

  // Images des calques (bibliothèque) : chargées une fois par média, libérées dès qu'aucun calque
  // ne les utilise. Un média signalé manquant par le serveur, ou dont le chargement échoue, est
  // dessiné comme MANQUANT (jamais omis en silence ; l'export, lui, est refusé).
  const images = useRef(new Map<string, ImageSlot>());
  const [imagesVersion, setImagesVersion] = useState(0);
  const imageIds = useMemo(
    () => [...new Set(imagePlacements.map((p) => p.assetId))].sort().join(','),
    [imagePlacements],
  );
  useEffect(() => {
    let alive = true;
    const wanted = new Set(imageIds ? imageIds.split(',') : []);
    const map = images.current;
    for (const [id, slot] of map) {
      if (!wanted.has(id)) {
        if (slot instanceof HTMLImageElement) slot.src = '';
        map.delete(id);
      }
    }
    for (const id of wanted) {
      if (assetStatus.get(id) === 'missing') {
        map.set(id, 'missing');
        continue;
      }
      const cur = map.get(id);
      if (cur instanceof HTMLImageElement || cur === 'loading') continue;
      map.set(id, 'loading');
      const img = new Image();
      img.decoding = 'async';
      img.src = libraryApi.fileUrl(id);
      void img
        .decode()
        .then(() => {
          if (alive && map.get(id) === 'loading') map.set(id, img);
        })
        .catch(() => {
          if (alive) map.set(id, 'missing');
        })
        .finally(() => alive && setImagesVersion((v) => v + 1));
    }
    // Redessin (médias retirés ou signalés manquants) après la mise à jour de la table.
    void Promise.resolve().then(() => alive && setImagesVersion((v) => v + 1));
    return () => {
      alive = false;
      // Chargements interrompus : relancés au prochain passage (jamais bloqués en « loading »).
      for (const [id, slot] of map) if (slot === 'loading') map.delete(id);
    };
  }, [imageIds, assetStatus]);

  // Effets sonores (bibliothèque) : décodés seulement si le clip a du son ET si au moins une piste
  // de l'enregistrement est autorisée par la DERNIÈRE décision vérifiée du serveur (export sans
  // son, aucune piste autorisée ou vérification indisponible ⇒ aucun effet sonore chargé, comme
  // l'export qui n'aurait aucun son). Libérés dès qu'ils ne sont plus utilisés. Chaque son est
  // en cours de chargement, chargé, ou en ÉCHEC (réponse HTTP, réseau, décodage) : un échec est
  // toujours affiché, jamais un son omis en silence.
  const sfxBuffers = useRef(new Map<string, AudioBuffer>());
  const [sfxLoaded, setSfxLoaded] = useState<string[]>([]);
  const [sfxFailed, setSfxFailed] = useState<Record<string, string>>({});
  const sfxIds = useMemo(
    () =>
      doc.audio.silent ? '' : [...new Set(doc.audio.sfx.map((x) => x.assetId))].sort().join(','),
    [doc.audio.silent, doc.audio.sfx],
  );
  const sfxAllowed = allowedAudio.length > 0;
  useEffect(() => {
    let alive = true;
    const map = sfxBuffers.current;
    const wanted = new Set(sfxAllowed && sfxIds ? sfxIds.split(',') : []);
    for (const id of [...map.keys()]) if (!wanted.has(id)) map.delete(id);
    // Nouvelle lecture de la bibliothèque : les échecs précédents sont retentés.
    const todo = [...wanted].filter((id) => !map.has(id) && assetStatus.get(id) === 'ok');
    void (async () => {
      const failures: Record<string, string> = {};
      if (todo.length) {
        const ctx = engine.current?.ctx ?? new AudioContext();
        engine.current ??= new AudioEngine(ctx);
        for (const id of todo) {
          let data: ArrayBuffer;
          try {
            const res = await fetch(libraryApi.fileUrl(id));
            if (!res.ok) {
              failures[id] = `réponse du serveur ${res.status}`;
              continue;
            }
            data = await res.arrayBuffer();
          } catch (err) {
            failures[id] = `réseau : ${err instanceof Error ? err.message : String(err)}`;
            continue;
          }
          try {
            const buffer = await ctx.decodeAudioData(data);
            if (alive) map.set(id, buffer);
          } catch {
            failures[id] = 'son illisible (décodage impossible)';
          }
        }
      }
      if (!alive) return;
      setSfxLoaded([...map.keys()].sort());
      setSfxFailed(failures);
    })();
    return () => {
      alive = false;
    };
  }, [sfxIds, sfxAllowed, assetStatus]);
  /** État de chaque effet sonore du clip (affiché sous l'aperçu). */
  const sfxReport = (sfxIds ? sfxIds.split(',') : []).map((id) => {
    const name = library?.assets?.find((a) => a.id === id)?.displayName ?? 'son';
    const st = assetStatus.get(id);
    if (sfxLoaded.includes(id)) return { id, name, state: 'ready' as const, message: '' };
    if (sfxFailed[id]) return { id, name, state: 'error' as const, message: sfxFailed[id]! };
    if (library?.assets && st !== 'ok') {
      return {
        id,
        name,
        state: 'error' as const,
        message: 'fichier manquant dans la bibliothèque',
      };
    }
    if (!library?.assets) {
      return { id, name, state: 'error' as const, message: 'bibliothèque illisible ou non lue' };
    }
    return { id, name, state: 'loading' as const, message: '' };
  });

  // Éléments <video> des calques (un par calque, cachés : seul le canvas est visible).
  const layerVideos = useRef(new Map<string, HTMLVideoElement>());
  const [layersVersion, setLayersVersion] = useState(0);
  const layerKey = useMemo(
    () =>
      (doc.videos ?? [])
        .map((v) => `${v.id}:${v.assetId}`)
        .sort()
        .join(','),
    [doc.videos],
  );
  useEffect(() => {
    const map = layerVideos.current;
    const wanted = new Map(
      (layerKey ? layerKey.split(',') : []).map((x) => x.split(':') as [string, string]),
    );
    for (const [id, el] of map) {
      if (wanted.get(id) !== el.dataset['asset']) {
        el.pause();
        el.removeAttribute('src');
        el.load();
        map.delete(id);
      }
    }
    for (const [id, assetId] of wanted) {
      if (map.has(id) || assetStatus.get(assetId) !== 'ok') continue;
      const el = document.createElement('video');
      el.dataset['asset'] = assetId;
      el.muted = true;
      el.playsInline = true;
      el.preload = 'auto';
      el.src = libraryApi.fileUrl(assetId);
      el.addEventListener('loadeddata', () => setLayersVersion((v) => v + 1));
      el.addEventListener('seeked', () => setLayersVersion((v) => v + 1));
      map.set(id, el);
    }
  }, [layerKey, assetStatus]);
  useEffect(
    () => () => {
      for (const el of layerVideos.current.values()) {
        el.pause();
        el.removeAttribute('src');
      }
      layerVideos.current.clear();
    },
    [],
  );
  // Son des calques vidéo : mêmes règles que l'export (export sonore, au moins une piste de
  // l'enregistrement autorisée, vidéo avec du son, calque non coupé), gain du calque.
  const layerAudio = useRef(new Map<string, GainNode>());

  const [clock] = useState(() => new PlaybackClock(browserTime, durationMs));
  useEffect(() => clock.setDuration(durationMs), [clock, durationMs]);
  const sync = useRef<VideoSync | null>(null);

  // Proxy (non masqué) : lu uniquement dans un élément caché ; jamais affiché tel quel.
  useEffect(() => {
    let alive = true;
    if (!media?.proxy || !session) return;
    void session.url(media.proxy.id).then((u) => alive && setProxyUrl(u));
    return () => {
      alive = false;
    };
  }, [media?.proxy, session]);

  // Pistes de montage : seules celles que le serveur a préparées (autorisées ET activées).
  useEffect(() => {
    let alive = true;
    if (!media || !session || !media.audio.length) {
      stems.current = [];
      ui.getState().setLoadedTracks([]);
      return;
    }
    void (async () => {
      const ctx = engine.current?.ctx ?? new AudioContext();
      engine.current ??= new AudioEngine(ctx);
      const out: LoadedStem[] = [];
      for (const a of media.audio) {
        if (!allowedAudio.includes(a.audioIndex)) continue; // jamais lue, même localement
        const res = await fetch(await session.url(a.id));
        if (!res.ok) continue;
        const buffer = await ctx.decodeAudioData(await res.arrayBuffer());
        out.push({
          audioIndex: a.audioIndex,
          srcStartMs: a.srcStartMs ?? 0,
          durationMs: buffer.duration * 1000,
          buffer,
        });
      }
      if (alive) {
        // Dernier contrôle : rien qui ne soit autorisé au moment de l'affectation.
        const ok = out.filter((x) => allowedAudio.includes(x.audioIndex));
        stems.current = ok;
        ui.getState().setLoadedTracks(ok.map((x) => x.audioIndex));
        setStemsFor(stemsKey(media, allowedAudio));
      }
    })().catch(() => {});
    return () => {
      alive = false;
    };
  }, [media, session, allowedAudio, ui]);

  const draw = useCallback(
    (t: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      compositor.current ??= new Compositor(canvas, makeCanvas);
      if (!sync.current && videoA.current && videoB.current) {
        sync.current = new VideoSync([videoA.current, videoB.current]);
      }
      const segs = segmentsV2(doc.segments);
      const scene = sceneAt(doc, t as EditMs, {
        src,
        out: PREVIEW_SIZE,
        allowedAudioIndexes: allowedAudio,
        allowedCaptionRoles: allowedRoles,
      });
      const placed = placeSegments(segs);
      const k = placed.findIndex((p) => p.editStartMs <= t && t < p.editEndMs);
      const proxyStart = media?.proxy?.srcStartMs ?? media?.window.srcStartMs ?? 0;
      const pos = editToSource(segs, t as EditMs);
      const target = pos?.kind === 'source' ? (pos.srcMs - proxyStart) / 1000 : null;
      const nextSeg = placed[k + 1]?.segment;
      const next =
        nextSeg?.kind === 'source'
          ? (nextSeg.srcStartMs - proxyStart) / 1000
          : nextSeg?.kind === 'freeze'
            ? (nextSeg.srcAtMs - proxyStart) / 1000
            : null;
      const v = sync.current;
      const seg = placed[k]?.segment;
      const tr = scene.transition;
      if (v) {
        v.update({
          segment: k,
          target,
          frozen: pos?.kind === 'source' && pos.frozen,
          playing: clock.playing,
          next,
          rate: seg?.kind === 'source' ? seg.speed : 1,
          incoming: tr
            ? {
                target: (tr.position.srcMs - proxyStart) / 1000,
                frozen: tr.position.frozen,
                rate: (() => {
                  const n = placed[k + 1]?.segment;
                  return n?.kind === 'source' ? n.speed : 1;
                })(),
              }
            : null,
        });
      }
      const el = v?.current() as HTMLVideoElement | undefined;
      const ready = el && el.readyState >= 2 && el.videoWidth > 0;
      const el2 = tr ? (v?.spare() as HTMLVideoElement | undefined) : undefined;
      const ready2 = el2 && el2.readyState >= 2 && el2.videoWidth > 0;
      // Calques vidéo : chaque élément est recalé sur l'instant de sa plage active.
      const ctxAudio = engine.current?.ctx ?? null;
      type LayerFrame = { placement: VideoOverlayPlacement; video: CanvasImageSource | null };
      const videos: LayerFrame[] = [
        ...videoPlacements.flatMap((placement): LayerFrame[] => {
          const elv = layerVideos.current.get(placement.id);
          const active = t >= placement.startMs && t < placement.endMs;
          if (!active) return [];
          if (!elv) return [{ placement, video: null }];
          const want = (t - placement.startMs + placement.videoStartMs) / 1000;
          const drift = elv.currentTime - want;
          if (!clock.playing) {
            if (!elv.paused) elv.pause();
            if (Math.abs(drift) > 0.001) elv.currentTime = want;
          } else {
            if (Math.abs(drift) > DRIFT_THRESHOLD_S) elv.currentTime = want;
            if (elv.paused) void elv.play().catch(() => {});
          }
          const audible =
            clock.playing &&
            !doc.audio.silent &&
            allowedAudio.length > 0 &&
            !placement.muted &&
            hasAudioById.get(placement.assetId) === true &&
            ctxAudio !== null;
          if (audible) {
            let g = layerAudio.current.get(placement.id);
            if (!g) {
              g = ctxAudio.createGain();
              ctxAudio.createMediaElementSource(elv).connect(g).connect(ctxAudio.destination);
              layerAudio.current.set(placement.id, g);
            }
            g.gain.value = dbToGain(placement.gainDb);
          }
          elv.muted = !audible;
          const ok = elv.readyState >= 2 && elv.videoWidth > 0;
          return ok ? [{ placement, video: elv as CanvasImageSource }] : [];
        }),
        ...missingVideos.map((m) => ({
          placement: {
            id: m.id,
            assetId: m.assetId,
            startMs: 0,
            endMs: Number.MAX_SAFE_INTEGER,
            videoStartMs: 0,
            frame: m.frame,
            opacity: m.opacity,
            z: m.z,
            gainDb: m.gainDb,
            muted: m.muted,
          },
          video: null,
        })),
      ];
      for (const [id, elv] of layerVideos.current) {
        const on = videoPlacements.some((p) => p.id === id && t >= p.startMs && t < p.endMs);
        if (!on && !elv.paused) elv.pause();
      }
      const camZooms = scene.effects
        .filter((e) => e.type === 'reaction_hold')
        .map((e) => ({
          startS: e.startS,
          endS: e.endS,
          factor: Math.min(1.3, e.params['factor'] ?? 1.08),
        }));
      compositor.current.render({
        scene,
        video: ready ? el : null,
        videoSize: ready
          ? { width: el.videoWidth, height: el.videoHeight }
          : { width: 2, height: 2 },
        src,
        captions,
        overlays,
        globalStyle: doc.captions.style,
        facecamZoom: zoomFactorAt(camZooms, t / 1000),
        images: imagePlacements.flatMap((placement) => {
          const slot = images.current.get(placement.assetId);
          if (slot === 'loading' || slot === undefined) return [];
          return [{ placement, image: slot === 'missing' ? null : slot }];
        }),
        videos,
        incoming: ready2
          ? { video: el2, videoSize: { width: el2.videoWidth, height: el2.videoHeight } }
          : null,
        colorFilter: (c) => `url(#${colorFilterId(c)})`,
      });
    },
    // `imagesVersion`, `layersVersion` : redessin quand une image ou une vidéo est prête.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      videoPlacements,
      missingVideos,
      hasAudioById,
      layersVersion,
      doc,
      src,
      allowedAudio,
      allowedRoles,
      media,
      captions,
      overlays,
      clock,
      imagePlacements,
      imagesVersion,
    ],
  );

  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    let alive = true;
    void loadEditorFonts().then(() => alive && setFontsReady(true));
    return () => {
      alive = false;
    };
  }, []);

  // Boucle de lecture.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      const c = clock;
      const t = c.now();
      draw(t);
      ui.getState().setPlayhead(t);
      if (c.ended()) {
        c.pause();
        engine.current?.stop();
        ui.getState().setPlaying(false);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, draw, ui, clock]);

  // À l'arrêt : image redessinée à chaque changement (tête de lecture, document, textes).
  useEffect(() => {
    if (playing) return;
    clock.seek(playhead);
    draw(playhead);
    const el = sync.current?.current() as HTMLVideoElement | undefined;
    const onSeeked = () => draw(ui.getState().playheadMs);
    el?.addEventListener('seeked', onSeeked);
    el?.addEventListener('loadeddata', onSeeked);
    return () => {
      el?.removeEventListener('seeked', onSeeked);
      el?.removeEventListener('loadeddata', onSeeked);
    };
  }, [playing, playhead, draw, ui, proxyUrl, clock, fontsReady]);

  const toggle = useCallback(async () => {
    const c = clock;
    if (ui.getState().playing) {
      c.pause();
      engine.current?.stop();
      ui.getState().setPlaying(false);
      return;
    }
    c.seek(ui.getState().playheadMs >= durationMs - 1 ? 0 : ui.getState().playheadMs);
    const e = engine.current;
    if (e && stems.current.length) {
      await e.ctx.resume();
      // Horloge maître : l'audio.
      const from = c.now();
      const t0 = e.play(doc, allowedAudio, stems.current, from, sfxBuffers.current);
      ui.getState().setPlayingTracks(e.tracks);
      c.setSource({ now: () => e.ctx.currentTime });
      c.seek(from);
      c.startAt(t0);
    } else {
      c.setSource(browserTime);
      c.play();
    }
    ui.getState().setPlaying(true);
  }, [ui, durationMs, doc, allowedAudio, clock]);

  useEffect(() => {
    const onToggle = () => void toggle();
    window.addEventListener('acs-editor-toggle', onToggle);
    return () => window.removeEventListener('acs-editor-toggle', onToggle);
  }, [toggle]);

  // Le document change pendant la lecture : la lecture s'arrête (plan audio à recalculer).
  useEffect(() => {
    if (!ui.getState().playing) return;
    clock.pause();
    engine.current?.stop();
    ui.getState().setPlaying(false);
  }, [doc, ui, clock]);

  useEffect(() => () => engine.current?.stop(), []);

  // Révocation d'un accord (relue par le store, indépendamment du document) : toute piste qui
  // n'est plus autorisée est retirée de la mémoire, et une lecture qui l'utilise s'arrête
  // IMMÉDIATEMENT, même si le montage n'a pas changé.
  useEffect(() => {
    const revoked = stems.current.filter((x) => !allowedAudio.includes(x.audioIndex));
    if (revoked.length) {
      // Buffers des pistes révoquées ou non vérifiables : libérés, plus jamais utilisables.
      stems.current = stems.current.filter((x) => allowedAudio.includes(x.audioIndex));
      ui.getState().setLoadedTracks(stems.current.map((x) => x.audioIndex));
    }
    const playingRevoked = ui.getState().playingTracks.some((i) => !allowedAudio.includes(i));
    if (ui.getState().playing && (playingRevoked || revoked.length)) {
      clock.pause();
      engine.current?.stop();
      ui.getState().setPlaying(false);
    }
  }, [allowedAudio, ui, clock]);

  const loadExact = async () => {
    setExactError(null);
    const at = ui.getState().playheadMs;
    try {
      const res = await fetch(editorApi.frameUrl(server.projectId, at));
      if (!res.ok) {
        const b = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        throw new Error(b?.error?.message ?? `Erreur HTTP ${res.status}`);
      }
      const url = URL.createObjectURL(await res.blob());
      setExact((old) => {
        if (old) URL.revokeObjectURL(old.url);
        return { url, atMs: at };
      });
    } catch (err) {
      setExactError(err instanceof Error ? err.message : String(err));
    }
  };

  /** Barre de progression : un clic (ou un glissement) place la tête de lecture. */
  const seekFromBar = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (r.width <= 0) return;
    if (ui.getState().playing) {
      clock.pause();
      engine.current?.stop();
      ui.getState().setPlaying(false);
    }
    const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    ui.getState().setPlayhead(Math.min(durationMs - 1, Math.max(0, f * durationMs)));
  };

  const frameMs = 1000 / fps;
  const step = (dir: number) => {
    if (ui.getState().playing) return;
    ui.getState().setPlayhead(Math.min(durationMs - 1, Math.max(0, playhead + dir * frameMs)));
  };

  return (
    <div className="editor-player">
      <div className="editor-stage" style={{ aspectRatio: '9 / 16' }}>
        <canvas
          ref={canvasRef}
          width={PREVIEW_SIZE.width}
          height={PREVIEW_SIZE.height}
          data-testid="editor-canvas"
          aria-label="Aperçu du clip"
        />
        {children}
        {!media?.proxy && <p className="editor-stage-note">Préparation du proxy…</p>}
      </div>
      {/* Filtres de couleur (v3) utilisés par le canvas : un par réglage distinct du document. */}
      <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
        {colors.map((c) => (
          <filter key={colorFilterId(c)} id={colorFilterId(c)} colorInterpolationFilters="sRGB">
            <feColorMatrix type="matrix" values={colorMatrix(c).join(' ')} />
          </filter>
        ))}
      </svg>
      {/* Proxy NON masqué : jamais affiché ; seul le canvas (aplats posés) est visible. */}
      <video
        ref={videoA}
        src={proxyUrl ?? undefined}
        muted
        playsInline
        preload="auto"
        hidden
        data-testid="proxy-a"
      />
      <video
        ref={videoB}
        src={proxyUrl ?? undefined}
        muted
        playsInline
        preload="auto"
        hidden
        data-testid="proxy-b"
      />
      <div
        className="editor-progress"
        role="slider"
        tabIndex={0}
        aria-label="Position dans le clip"
        aria-valuemin={0}
        aria-valuemax={Math.round(durationMs)}
        aria-valuenow={Math.round(playhead)}
        data-testid="progress"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture?.(e.pointerId);
          seekFromBar(e);
        }}
        onPointerMove={(e) => {
          if (e.buttons & 1) seekFromBar(e);
        }}
      >
        <div
          className="editor-progress-fill"
          style={{ width: `${durationMs > 0 ? Math.min(100, (playhead / durationMs) * 100) : 0}%` }}
        />
      </div>
      <div className="editor-transport" role="group" aria-label="Lecture">
        <button type="button" onClick={() => step(-1)} aria-label="Image précédente">
          ◀︎|
        </button>
        <button type="button" onClick={() => void toggle()} data-testid="play-toggle">
          {playing ? 'Pause' : 'Lecture'}
        </button>
        <button type="button" onClick={() => step(1)} aria-label="Image suivante">
          |▶︎
        </button>
        <span className="mono" data-testid="playhead">
          {(playhead / 1000).toFixed(2)} s / {(durationMs / 1000).toFixed(2)} s
        </span>
        <span className="small muted">
          {audioState === 'ready'
            ? 'son : pistes autorisées'
            : audioState === 'loading'
              ? 'chargement du son…'
              : 'aperçu muet'}
        </span>
        <span hidden data-testid="audio-loaded">
          {loadedTracks.join(',')}
        </span>
        <span hidden data-testid="sfx-loaded">
          {sfxReport.filter((x) => x.state === 'ready').length}
        </span>
        <span className="small muted" data-testid="audio-playing">
          {playingTracks.length ? `pistes jouées : ${playingTracks.join(', ')}` : ''}
        </span>
        <button type="button" onClick={() => void loadExact()}>
          Image exacte
        </button>
      </div>
      {sfxReport.length > 0 && !sfxAllowed && (
        <p className="warning small" data-testid="sfx-blocked">
          Effets sonores non chargés : aucune piste audio autorisée (ou autorisations non
          vérifiables). Ils ne sont pas entendus dans l’aperçu.
        </p>
      )}
      {sfxAllowed && sfxReport.some((x) => x.state === 'loading') && (
        <p className="small muted" data-testid="sfx-loading">
          Chargement des effets sonores…
        </p>
      )}
      {sfxAllowed &&
        sfxReport
          .filter((x) => x.state === 'error')
          .map((x) => (
            <p key={x.id} className="error small" role="alert" data-testid="sfx-error">
              Effet sonore « {x.name} » non chargé ({x.message}) : il n’est pas entendu dans
              l’aperçu.
            </p>
          ))}
      {exactError && <p className="error">{exactError}</p>}
      {exact && (
        <figure className="editor-exact">
          <img
            src={exact.url}
            alt={`Image exacte de l’export à ${(exact.atMs / 1000).toFixed(2)} s`}
          />
          <figcaption className="small muted">
            Image exacte (FFmpeg) à {(exact.atMs / 1000).toFixed(2)} s : elle fait foi.
          </figcaption>
        </figure>
      )}
    </div>
  );
}
