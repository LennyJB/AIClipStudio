import { useRef, useState } from 'react';
import type { ThumbnailLayout } from '../api';

export interface NormRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Plus petit recadrage accepté (fraction de l'image). */
export const MIN_CROP = 0.02;

/** Rectangle normalisé (0..1) entre deux points, borné à l'image et jamais trop petit. */
export function rectBetween(a: { x: number; y: number }, b: { x: number; y: number }): NormRect {
  const c = (v: number) => Math.min(1, Math.max(0, v));
  const x0 = c(Math.min(a.x, b.x));
  const y0 = c(Math.min(a.y, b.y));
  const x1 = c(Math.max(a.x, b.x));
  const y1 = c(Math.max(a.y, b.y));
  const w = Math.max(MIN_CROP, x1 - x0);
  const h = Math.max(MIN_CROP, y1 - y0);
  return {
    x: Math.min(x0, 1 - w),
    y: Math.min(y0, 1 - h),
    w,
    h,
  };
}

const W = 320;
const H = 180;

interface Props {
  crop: NormRect;
  disabled: boolean;
  onCommit: (r: NormRect) => void;
  /** Vignette de l'image SOURCE à la tête de lecture (zones sensibles déjà masquées). */
  thumb?: { sprite: string; layout: ThumbnailLayout; srcMs: number } | null;
}

/**
 * Choix à la souris de la zone de l'image SOURCE (16:9) affichée par un calque : on trace un
 * rectangle sur la vignette (masquée) de l'instant courant. Un tracé = un seul geste.
 */
export function CropPicker({ crop, disabled, onCommit, thumb }: Props) {
  const box = useRef<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState<{
    a: { x: number; y: number };
    b: { x: number; y: number };
  } | null>(null);
  const at = (e: React.PointerEvent) => {
    const r = box.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  const shown = draft ? rectBetween(draft.a, draft.b) : crop;

  let background: React.CSSProperties = {};
  if (thumb) {
    const l = thumb.layout;
    const idx = Math.min(
      l.count - 1,
      Math.max(0, Math.floor((thumb.srcMs - l.windowStartMs) / l.intervalMs)),
    );
    background = {
      backgroundImage: `url(${thumb.sprite})`,
      backgroundSize: `${l.columns * W}px ${l.rows * H}px`,
      backgroundPosition: `-${(idx % l.columns) * W}px -${Math.floor(idx / l.columns) * H}px`,
    };
  }

  return (
    <div className="crop-picker">
      <div
        ref={box}
        className={`crop-picker-frame${disabled ? ' disabled' : ''}`}
        style={{ width: W, height: H, ...background }}
        data-testid="crop-picker"
        role="application"
        aria-label="Zone de l’image source : tracer un rectangle"
        onPointerDown={(e) => {
          if (disabled) return;
          (e.target as Element).setPointerCapture?.(e.pointerId);
          const p = at(e);
          setDraft({ a: p, b: p });
        }}
        onPointerMove={(e) => draft && setDraft({ ...draft, b: at(e) })}
        onPointerUp={(e) => {
          if (!draft) return;
          const r = rectBetween(draft.a, at(e));
          setDraft(null);
          onCommit(r);
        }}
      >
        <div
          className="crop-picker-rect"
          style={{
            left: `${shown.x * 100}%`,
            top: `${shown.y * 100}%`,
            width: `${shown.w * 100}%`,
            height: `${shown.h * 100}%`,
          }}
        />
      </div>
      <p className="small muted">
        {thumb
          ? 'Tracez à la souris la zone à afficher (cam, jeu…). Les zones sensibles restent masquées.'
          : 'Vignettes en préparation : tracez quand même, ou réglez les valeurs ci-dessous.'}
      </p>
    </div>
  );
}
