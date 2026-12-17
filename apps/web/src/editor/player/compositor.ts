/**
 * Composition de l'aperçu sur canvas (docs/plan-etape-7.md §2.4, §5.3), à partir de la SCÈNE
 * partagée avec le plan FFmpeg (`sceneAt`) : même géométrie, mêmes masques, mêmes effets, mêmes
 * lignes de texte.
 *
 * Ordre (identique à l'export) :
 *   image source (proxy NON masqué, jamais affiché tel quel) → couleur (v3) → aplats OPAQUES sur
 *   l'image source → flou créatif → calques de la disposition → transition (v3 : segment entrant
 *   composé de la même façon, puis mélangé) → zooms → secousse → éclair → calques image, mèmes et
 *   vidéos importées (bibliothèque, ordre d'empilement commun) → sous-titres → calques texte.
 * Les calques image sont posés sur l'image COMPOSÉE : ils ne touchent jamais le tampon source, où
 * les aplats sont posés ; une partie transparente d'un calque laisse voir l'aplat, jamais la source.
 * Un média manquant est dessiné comme tel (hachures et libellé), jamais omis en silence.
 * Le proxy n'est dessiné que dans un tampon hors écran ; les aplats y sont posés AVANT que la
 * moindre partie n'en soit copiée vers le canvas visible : aucune zone sensible ne peut s'afficher.
 *
 * Limite assumée (§2.4) : le texte (canvas contre libass) peut différer de quelques pixels ;
 * « Image exacte » (FFmpeg) fait foi.
 */
import {
  CAPTION_MARGIN_H,
  CAPTION_POSITIONS,
  flashAlphaAt,
  overlayPixelRect,
  regionCenterOnOutput,
  shakeOffsetAt,
  TEXT_CANVAS,
  TEXT_OVERLAY_OUTLINE_PX,
  textOverlayFontPx,
  upperText,
  wrapWords,
  zoomFactorAt,
  type CaptionLine,
  type CaptionStyle,
  type ColorAdjust,
  type ImageOverlayPlacement,
  type PixelRect,
  type Scene,
  type TextOverlayLine,
  type VideoOverlayPlacement,
} from '@acs/timeline';

export interface CanvasLike {
  width: number;
  height: number;
  getContext(id: '2d'): CanvasRenderingContext2D | null;
}

export interface FrameInput {
  scene: Scene;
  /** Image du proxy à l'instant source de la scène (null : pas encore chargée). */
  video: CanvasImageSource | null;
  videoSize: { width: number; height: number };
  /** Dimensions de l'enregistrement (repère des masques et recadrages de la scène). */
  src: { width: number; height: number };
  captions: readonly CaptionLine[];
  overlays: readonly TextOverlayLine[];
  globalStyle: CaptionStyle;
  /** Zooms de la facecam (`reaction_hold`) actifs : facteur à l'instant. */
  facecamZoom: number;
  /**
   * Calques image (bibliothèque) : placement partagé avec l'export et image décodée (null : média
   * manquant ou pas encore chargé, dessiné comme manquant).
   */
  images?: readonly { placement: ImageOverlayPlacement; image: CanvasImageSource | null }[];
  /**
   * Vidéos importées en calques (v3) : placement partagé avec l'export et image courante (null :
   * média manquant ou pas encore décodé, dessiné comme manquant). Empilées avec les images
   * (même ordre que l'export : z, identifiant, début).
   */
  videos?: readonly { placement: VideoOverlayPlacement; video: CanvasImageSource | null }[];
  /**
   * Transition (v3) : image du proxy à l'instant du segment ENTRANT (`scene.transition`) ; null
   * tant qu'elle n'est pas prête (le segment sortant est alors montré seul).
   */
  incoming?: { video: CanvasImageSource; videoSize: { width: number; height: number } } | null;
  /** Filtre canvas d'un réglage de couleur (v3) ; absent : couleur ignorée par l'aperçu. */
  colorFilter?: ((c: ColorAdjust) => string) | undefined;
}

/** Branche d'un segment : image source, aplats, couleur et calques de disposition. */
interface Branch {
  video: CanvasImageSource;
  videoSize: { width: number; height: number };
  masks: readonly PixelRect[];
  layers: Scene['layers'];
  color: ColorAdjust | null;
}

type StackItem =
  | { type: 'image'; placement: ImageOverlayPlacement; source: CanvasImageSource | null }
  | { type: 'video'; placement: VideoOverlayPlacement; source: CanvasImageSource | null };

/** Ordre d'empilement commun aux images et aux vidéos (identique à l'export). */
export function overlayStack(
  images: FrameInput['images'] = [],
  videos: FrameInput['videos'] = [],
): StackItem[] {
  return [
    ...images.map((i) => ({ type: 'image' as const, placement: i.placement, source: i.image })),
    ...videos.map((v) => ({ type: 'video' as const, placement: v.placement, source: v.video })),
  ].sort(
    (a, b) =>
      a.placement.z - b.placement.z ||
      (a.placement.id < b.placement.id ? -1 : a.placement.id > b.placement.id ? 1 : 0) ||
      a.placement.startMs - b.placement.startMs,
  );
}

const FONT_FAMILY: Record<CaptionStyle['font'], { family: string; weight: number }> = {
  'Montserrat ExtraBold': { family: '"Montserrat ExtraBold"', weight: 800 },
  Inter: { family: '"Inter"', weight: 700 },
};

/** Rectangle source (pixels de l'enregistrement) → pixels du proxy, élargi vers l'extérieur. */
export function toProxyRect(
  r: PixelRect,
  src: { width: number; height: number },
  proxy: { width: number; height: number },
): PixelRect {
  const kx = proxy.width / src.width;
  const ky = proxy.height / src.height;
  const x = Math.floor(r.x * kx);
  const y = Math.floor(r.y * ky);
  return {
    x,
    y,
    w: Math.min(proxy.width - x, Math.ceil((r.x + r.w) * kx) - x),
    h: Math.min(proxy.height - y, Math.ceil((r.y + r.h) * ky) - y),
  };
}

export class Compositor {
  private readonly source: CanvasLike;
  private readonly source2: CanvasLike;
  private readonly work: CanvasLike;
  private readonly work2: CanvasLike;
  private readonly tmp: CanvasLike;

  constructor(
    private readonly out: CanvasLike,
    make: (w: number, h: number) => CanvasLike,
  ) {
    this.source = make(2, 2);
    this.work = make(out.width, out.height);
    this.tmp = make(out.width, out.height);
    // Segment entrant d'une transition (v3).
    this.source2 = make(2, 2);
    this.work2 = make(out.width, out.height);
  }

  /** Tampon source après aplats (tests : vérification des pixels masqués). */
  sourceBuffer(): CanvasLike {
    return this.source;
  }

  render(f: FrameInput): void {
    const ctx = this.out.getContext('2d');
    const work = this.work.getContext('2d');
    if (!ctx || !work) return;
    const s = f.scene;
    this.fill(work, s.background);

    if (s.position?.kind === 'source' && f.video && s.layers.length) {
      this.drawBranch(work, this.source, f, {
        video: f.video,
        videoSize: f.videoSize,
        masks: s.masks,
        layers: s.layers,
        color: s.color,
      });
      const tr = s.transition;
      const work2 = this.work2.getContext('2d');
      if (tr && f.incoming && work2) {
        this.fill(work2, s.background);
        this.drawBranch(work2, this.source2, f, {
          video: f.incoming.video,
          videoSize: f.incoming.videoSize,
          masks: tr.masks,
          layers: tr.layers,
          color: tr.color,
        });
        this.blend(work, tr.kind, tr.progress, s.background);
      }
    }
    this.compositeEffects(work, f);

    ctx.save();
    ctx.drawImage(this.work as unknown as CanvasImageSource, 0, 0);
    ctx.restore();
    for (const item of overlayStack(f.images, f.videos)) {
      const p = item.placement;
      if (s.editMs >= p.startMs && s.editMs < p.endMs) this.drawImageOverlay(ctx, item.source, p);
    }
    for (const line of f.captions) this.drawCaption(ctx, line, f.globalStyle, s.editMs);
    for (const o of f.overlays) {
      if (s.editMs >= o.startMs && s.editMs < o.endMs) this.drawOverlay(ctx, o);
    }
  }

  private fill(c: CanvasRenderingContext2D, color: string) {
    c.save();
    c.globalAlpha = 1;
    c.fillStyle = color;
    c.fillRect(0, 0, this.out.width, this.out.height);
    c.restore();
  }

  private drawBranch(work: CanvasRenderingContext2D, buffer: CanvasLike, f: FrameInput, b: Branch) {
    this.prepareSource(buffer, f, b);
    for (const l of b.layers) this.drawLayer(work, buffer, l, f, b.videoSize);
  }

  /**
   * Mélange de la transition (v3), même progression que `xfade` : `work` contient le segment
   * sortant, `work2` le segment entrant ; le résultat est laissé dans `work`.
   */
  private blend(
    work: CanvasRenderingContext2D,
    kind: NonNullable<Scene['transition']>['kind'],
    p: number,
    background: string,
  ) {
    const W = this.out.width;
    const H = this.out.height;
    const incoming = this.work2 as unknown as CanvasImageSource;
    work.save();
    if (kind === 'crossfade') {
      work.globalAlpha = p;
      work.drawImage(incoming, 0, 0);
    } else if (kind === 'fade_black') {
      // Première moitié : le sortant s'assombrit ; seconde : l'entrant sort du noir.
      if (p >= 0.5) work.drawImage(incoming, 0, 0);
      work.globalAlpha = p < 0.5 ? p * 2 : 2 - p * 2;
      work.fillStyle = '#000000';
      work.fillRect(0, 0, W, H);
    } else {
      const tmp = this.tmp.getContext('2d')!;
      if (this.tmp.width !== W || this.tmp.height !== H) {
        this.tmp.width = W;
        this.tmp.height = H;
      }
      tmp.clearRect(0, 0, W, H);
      tmp.drawImage(this.work as unknown as CanvasImageSource, 0, 0);
      work.fillStyle = background;
      work.fillRect(0, 0, W, H);
      const [dx, dy] = kind === 'slide_left' ? [Math.round(W * p), 0] : [0, Math.round(H * p)];
      work.drawImage(this.tmp as unknown as CanvasImageSource, -dx, -dy);
      work.drawImage(
        incoming,
        kind === 'slide_left' ? W - dx : 0,
        kind === 'slide_up' ? H - dy : 0,
      );
    }
    work.restore();
  }

  /** Image source → tampon hors écran : couleur, aplats OPAQUES, puis flou créatif. */
  private prepareSource(buffer: CanvasLike, f: FrameInput, b: Branch) {
    const { width: pw, height: ph } = b.videoSize;
    if (buffer.width !== pw || buffer.height !== ph) {
      buffer.width = pw;
      buffer.height = ph;
    }
    const c = buffer.getContext('2d')!;
    c.save();
    // Couleur AVANT les aplats (comme l'export) : un aplat reste noir.
    c.filter = b.color && f.colorFilter ? f.colorFilter(b.color) : 'none';
    c.globalAlpha = 1;
    c.drawImage(b.video, 0, 0, pw, ph);
    c.filter = 'none';
    // Aplats : posés AVANT toute copie du tampon (protection de confidentialité).
    c.fillStyle = '#000000';
    for (const m of b.masks) {
      const r = toProxyRect(m, f.src, b.videoSize);
      c.fillRect(r.x, r.y, r.w, r.h);
    }
    c.restore();
    // Flou créatif APRÈS les aplats (jamais une protection).
    for (const e of f.scene.effects) {
      if (e.type !== 'blur_region' || !e.region) continue;
      const r = toProxyRect(e.region, f.src, b.videoSize);
      const t = this.tmp.getContext('2d')!;
      if (this.tmp.width < r.w || this.tmp.height < r.h) {
        this.tmp.width = Math.max(this.tmp.width, r.w);
        this.tmp.height = Math.max(this.tmp.height, r.h);
      }
      t.save();
      t.clearRect(0, 0, r.w, r.h);
      t.drawImage(buffer as unknown as CanvasImageSource, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
      t.restore();
      c.save();
      c.filter = `blur(${((e.params['sigma'] ?? 20) * pw) / f.src.width}px)`;
      c.beginPath();
      c.rect(r.x, r.y, r.w, r.h);
      c.clip();
      c.drawImage(this.tmp as unknown as CanvasImageSource, 0, 0, r.w, r.h, r.x, r.y, r.w, r.h);
      c.restore();
    }
  }

  private drawLayer(
    work: CanvasRenderingContext2D,
    buffer: CanvasLike,
    l: Scene['layers'][number],
    f: FrameInput,
    videoSize: { width: number; height: number },
  ) {
    let crop = toProxyRect(l.crop, f.src, videoSize);
    if (l.role === 'facecam' && f.facecamZoom > 1) {
      // Zoom de la facecam : centre du calque, comme `zoompan` sur le calque.
      const w = crop.w / f.facecamZoom;
      const h = crop.h / f.facecamZoom;
      crop = { x: crop.x + (crop.w - w) / 2, y: crop.y + (crop.h - h) / 2, w, h };
    }
    work.save();
    if (l.blurred) work.filter = `blur(${Math.max(4, Math.round((30 * this.out.width) / 1080))}px)`;
    work.drawImage(
      buffer as unknown as CanvasImageSource,
      crop.x,
      crop.y,
      crop.w,
      crop.h,
      l.frame.x,
      l.frame.y,
      l.frame.w,
      l.frame.h,
    );
    work.restore();
  }

  private compositeEffects(work: CanvasRenderingContext2D, f: FrameInput) {
    const W = this.out.width;
    const H = this.out.height;
    const t = f.scene.editMs / 1000;
    const fx = f.scene.effects;
    const zooms = fx
      .filter((e) => e.type === 'punch_zoom' || e.type === 'zoom')
      .map((e) => ({
        startS: e.startS,
        endS: e.endS,
        factor: Math.min(e.type === 'zoom' ? 3 : 1.3, Math.max(1, e.params['factor'] ?? 1)),
      }));
    const tmp = this.tmp.getContext('2d')!;
    const copy = () => {
      if (this.tmp.width !== W || this.tmp.height !== H) {
        this.tmp.width = W;
        this.tmp.height = H;
      }
      tmp.clearRect(0, 0, W, H);
      tmp.drawImage(this.work as unknown as CanvasImageSource, 0, 0);
    };
    const z = zoomFactorAt(zooms, t);
    if (z > 1.0001) {
      let center = { cx: 0.5, cy: 0.5 };
      for (const e of fx) {
        if (e.type === 'zoom' && e.region && e.startS <= t && t <= e.endS) {
          center = regionCenterOnOutput(f.scene.layers, e.region, { width: W, height: H });
        }
      }
      const w = W / z;
      const h = H / z;
      const sx = Math.min(Math.max(center.cx * W - w / 2, 0), W - w);
      const sy = Math.min(Math.max(center.cy * H - h / 2, 0), H - h);
      copy();
      work.drawImage(this.tmp as unknown as CanvasImageSource, sx, sy, w, h, 0, 0, W, H);
    }
    let dx = 0;
    let dy = 0;
    for (const e of fx) {
      if (e.type !== 'shake') continue;
      const o = shakeOffsetAt(
        {
          startS: e.startS,
          endS: e.endS,
          amplitude: Math.min(0.05, e.params['amplitude'] ?? 0.01),
        },
        t,
        W,
      );
      dx += o.dx;
      dy += o.dy;
    }
    if (dx || dy) {
      copy();
      work.drawImage(this.tmp as unknown as CanvasImageSource, dx, dy);
    }
    for (const e of fx) {
      if (e.type !== 'flash') continue;
      const a = flashAlphaAt(
        { startS: e.startS, endS: e.endS, intensity: Math.min(1, e.params['intensity'] ?? 0.8) },
        t,
      );
      if (a <= 0) continue;
      work.save();
      work.globalAlpha = a;
      work.fillStyle = '#FFFFFF';
      work.fillRect(0, 0, W, H);
      work.restore();
    }
  }

  private drawCaption(
    ctx: CanvasRenderingContext2D,
    line: CaptionLine,
    global: CaptionStyle,
    editMs: number,
  ) {
    if (editMs < line.startMs || editMs >= line.endMs) return;
    const style = line.style ?? global;
    const k = this.out.width / TEXT_CANVAS.width;
    const size = (line.emphasize ? style.sizePx * 1.08 : style.sizePx) * k;
    const words = (line.words?.length ? line.words.map((w) => w.text) : line.text.split(' '))
      .map((w) => upperText(w, style.uppercase))
      .filter(Boolean);
    const wrapped = wrapWords(words, style.maxCharsPerLine, style.maxLines);
    const font = FONT_FAMILY[style.font];
    const lh = size * 1.2;
    const blockH = lh * wrapped.length;
    const pos = CAPTION_POSITIONS[style.position];
    let top: number;
    let cx = this.out.width / 2;
    if (line.position) {
      cx = line.position.x * this.out.width;
      top = line.position.y * this.out.height - blockH / 2;
    } else if (pos.alignment === 2) top = this.out.height - pos.marginV * k - blockH;
    else if (pos.alignment === 8) top = pos.marginV * k;
    else top = (this.out.height - blockH) / 2;
    ctx.save();
    ctx.font = `${font.weight} ${size}px ${font.family}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    const maxW = this.out.width - 2 * CAPTION_MARGIN_H * k;
    let index = 0;
    wrapped.forEach((ln, i) => {
      const y = top + lh * i + lh / 2;
      const text = ln.join(' ');
      if (style.shadow) {
        ctx.fillStyle = 'rgba(0,0,0,0.5)';
        ctx.fillText(text, cx + 2 * k, y + 2 * k, maxW);
      }
      if (style.outlinePx > 0) {
        ctx.strokeStyle = style.outlineColor;
        ctx.lineWidth = style.outlinePx * 2 * k;
        ctx.strokeText(text, cx, y, maxW);
      }
      // Mot prononcé : couleur de mise en évidence une fois son instant atteint (karaoké).
      if (style.karaoke && line.words && !line.emphasize) {
        const total = ctx.measureText(text).width;
        let x = cx - total / 2;
        ctx.textAlign = 'left';
        for (const w of ln) {
          const src = line.words[index++];
          const shown = upperText(w, style.uppercase);
          ctx.fillStyle = src && editMs >= src.startMs ? style.highlightColor : style.color;
          ctx.fillText(shown, x, y);
          x += ctx.measureText(`${shown} `).width;
        }
        ctx.textAlign = 'center';
      } else {
        ctx.fillStyle = line.emphasize ? style.highlightColor : style.color;
        ctx.fillText(text, cx, y, maxW);
      }
    });
    ctx.restore();
  }

  /** Calque image ou vidéo : étiré à son cadre (même arrondi que FFmpeg), opacité en alpha global. */
  private drawImageOverlay(
    ctx: CanvasRenderingContext2D,
    image: CanvasImageSource | null,
    p: ImageOverlayPlacement | VideoOverlayPlacement,
  ) {
    const r = overlayPixelRect(p.frame, this.out.width, this.out.height);
    ctx.save();
    if (image) {
      ctx.globalAlpha = p.opacity;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, r.x, r.y, r.w, r.h);
    } else {
      // Média manquant : signalé dans l'aperçu (l'export, lui, est refusé).
      ctx.fillStyle = 'rgba(180, 0, 0, 0.55)';
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.rect(r.x, r.y, r.w, r.h);
      ctx.clip();
      ctx.beginPath();
      for (let x = r.x - r.h; x < r.x + r.w; x += 12) {
        ctx.moveTo(x, r.y + r.h);
        ctx.lineTo(x + r.h, r.y);
      }
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 14px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Média manquant', r.x + r.w / 2, r.y + r.h / 2);
    }
    ctx.restore();
  }

  private drawOverlay(ctx: CanvasRenderingContext2D, o: TextOverlayLine) {
    const k = this.out.width / TEXT_CANVAS.width;
    const size = textOverlayFontPx(o.frame.h) * k;
    ctx.save();
    ctx.globalAlpha = o.opacity;
    ctx.font = `800 ${size}px "Montserrat ExtraBold"`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    const cx = (o.frame.x + o.frame.w / 2) * this.out.width;
    const cy = (o.frame.y + o.frame.h / 2) * this.out.height;
    ctx.strokeStyle = '#000000';
    ctx.lineWidth = TEXT_OVERLAY_OUTLINE_PX * 2 * k;
    ctx.strokeText(o.text, cx, cy);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(o.text, cx, cy);
    ctx.restore();
  }
}
