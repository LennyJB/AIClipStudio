/**
 * Séparateur redimensionnable entre l'aperçu et l'inspecteur : glisser à la souris, ou flèches
 * gauche/droite au clavier (Début/Fin pour les bornes). Largeur mémorisée dans ce navigateur.
 */
import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { usePersistentState } from '../ui/components';

export const INSPECTOR_MIN = 300;
export const INSPECTOR_MAX = 760;
/** Largeur minimale laissée à l'aperçu. */
const PLAYER_MIN = 360;
const STEP = 24;

export function useInspectorWidth() {
  const [width, setWidth] = usePersistentState('acs.inspectorWidth', 420);
  const style = { '--inspector-w': `${width}px` } as CSSProperties;
  return { width, setWidth, style };
}

export function clampInspector(w: number, container: number | null): number {
  const max = container ? Math.min(INSPECTOR_MAX, container - PLAYER_MIN) : INSPECTOR_MAX;
  return Math.round(Math.max(INSPECTOR_MIN, Math.min(Math.max(INSPECTOR_MIN, max), w)));
}

export function Splitter({ width, onChange }: { width: number; onChange: (w: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const container = () => ref.current?.parentElement?.getBoundingClientRect() ?? null;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    const box = container();
    if (!box) return;
    onChange(clampInspector(box.right - e.clientX, box.width));
  };
  const stop = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    e.currentTarget.releasePointerCapture(e.pointerId);
    setDragging(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const box = container();
    const deltas: Record<string, number> = { ArrowLeft: STEP, ArrowRight: -STEP };
    let next: number | null = null;
    if (e.key in deltas) next = width + deltas[e.key]!;
    else if (e.key === 'Home') next = INSPECTOR_MIN;
    else if (e.key === 'End') next = INSPECTOR_MAX;
    if (next === null) return;
    // Les flèches ne déplacent pas la tête de lecture tant que le séparateur a le focus.
    e.preventDefault();
    e.stopPropagation();
    onChange(clampInspector(next, box?.width ?? null));
  };

  return (
    <div
      ref={ref}
      className={`editor-splitter${dragging ? ' dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Largeur de l’inspecteur"
      aria-valuemin={INSPECTOR_MIN}
      aria-valuemax={INSPECTOR_MAX}
      aria-valuenow={width}
      tabIndex={0}
      title="Glisser pour redimensionner l’inspecteur (flèches au clavier)"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={stop}
      onPointerCancel={stop}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onChange(clampInspector(420, container()?.width ?? null))}
      data-testid="editor-splitter"
    />
  );
}
