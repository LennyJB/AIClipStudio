/**
 * Séparateurs redimensionnables de l'éditeur (PR B) : panneau d'outils (gauche), inspecteur
 * (droite) et timeline (bas). Glisser à la souris, ou flèches au clavier (Début / Fin pour les
 * bornes, double-clic : taille par défaut). Tailles mémorisées dans ce navigateur.
 */
import { useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { usePersistentState } from '../ui/components';

export interface PanelBounds {
  min: number;
  max: number;
  initial: number;
}

export const PANELS = {
  left: { min: 220, max: 560, initial: 320 },
  right: { min: 260, max: 640, initial: 340 },
  bottom: { min: 160, max: 720, initial: 300 },
} as const satisfies Record<string, PanelBounds>;

const STEP = 24;

export const clampPanel = (v: number, b: PanelBounds) =>
  Math.round(Math.max(b.min, Math.min(b.max, v)));

/** Tailles des trois panneaux (pixels), mémorisées. */
export function usePanelSizes() {
  const [left, setLeft] = usePersistentState<number>('acs.editor.left', PANELS.left.initial);
  const [right, setRight] = usePersistentState<number>('acs.editor.right', PANELS.right.initial);
  const [bottom, setBottom] = usePersistentState<number>(
    'acs.editor.bottom',
    PANELS.bottom.initial,
  );
  const style = {
    '--tools-w': `${clampPanel(left, PANELS.left)}px`,
    '--inspector-w': `${clampPanel(right, PANELS.right)}px`,
    '--timeline-h': `${clampPanel(bottom, PANELS.bottom)}px`,
  } as CSSProperties;
  return { left, setLeft, right, setRight, bottom, setBottom, style };
}

/**
 * Séparateur. `axis` x : largeur d'un panneau latéral ; y : hauteur de la timeline. `sign` : +1
 * si glisser vers la droite (ou le bas) AGRANDIT le panneau, −1 sinon.
 */
export function Splitter(props: {
  axis: 'x' | 'y';
  sign: 1 | -1;
  value: number;
  bounds: PanelBounds;
  onChange: (v: number) => void;
  label: string;
  testId?: string;
}) {
  const { axis, sign, value, bounds, onChange } = props;
  const [drag, setDrag] = useState<{ p0: number; v0: number } | null>(null);
  const pos = (e: PointerEvent) => (axis === 'x' ? e.clientX : e.clientY);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDrag({ p0: pos(e), v0: value });
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    onChange(clampPanel(drag.v0 + sign * (pos(e) - drag.p0), bounds));
  };
  const stop = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    setDrag(null);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const fwd = axis === 'x' ? 'ArrowRight' : 'ArrowDown';
    const back = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
    let next: number | null = null;
    if (e.key === fwd) next = value + sign * STEP;
    else if (e.key === back) next = value - sign * STEP;
    else if (e.key === 'Home') next = bounds.min;
    else if (e.key === 'End') next = bounds.max;
    if (next === null) return;
    // Les flèches ne déplacent pas la tête de lecture tant que le séparateur a le focus.
    e.preventDefault();
    e.stopPropagation();
    onChange(clampPanel(next, bounds));
  };

  return (
    <div
      className={`editor-splitter ${axis === 'x' ? 'vertical' : 'horizontal'}${drag ? ' dragging' : ''}`}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      aria-label={props.label}
      aria-valuemin={bounds.min}
      aria-valuemax={bounds.max}
      aria-valuenow={clampPanel(value, bounds)}
      tabIndex={0}
      title={`${props.label} : glisser pour redimensionner (flèches au clavier, double-clic : taille par défaut)`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={stop}
      onPointerCancel={stop}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onChange(bounds.initial)}
      data-testid={props.testId}
    />
  );
}
