import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CropPicker, MIN_CROP, rectBetween } from './CropPicker';
import { duplicateLayer, MAX_LAYERS, newCamLayer } from './Inspector';

afterEach(cleanup);

describe('recadrage d’un calque à la souris', () => {
  it('rectangle entre deux points, dans n’importe quel sens, borné à l’image', () => {
    expect(rectBetween({ x: 0.8, y: 0.9 }, { x: 0.5, y: 0.6 })).toEqual({
      x: 0.5,
      y: 0.6,
      w: expect.closeTo(0.3, 6),
      h: expect.closeTo(0.3, 6),
    });
    const out = rectBetween({ x: -0.2, y: 0.5 }, { x: 1.4, y: 2 });
    expect(out).toMatchObject({ x: 0, y: 0.5, w: 1, h: 0.5 });
    // Un simple clic ne donne jamais un rectangle vide ni hors de l'image.
    const tiny = rectBetween({ x: 0.995, y: 0.995 }, { x: 0.995, y: 0.995 });
    expect(tiny.w).toBe(MIN_CROP);
    expect(tiny.x + tiny.w).toBeLessThanOrEqual(1);
  });

  it('un tracé = un seul envoi, en coordonnées normalisées de l’image source', () => {
    const onCommit = vi.fn();
    render(<CropPicker crop={{ x: 0, y: 0, w: 1, h: 1 }} disabled={false} onCommit={onCommit} />);
    const box = screen.getByTestId('crop-picker');
    vi.spyOn(box, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 50,
      width: 320,
      height: 180,
    } as DOMRect);
    fireEvent.pointerDown(box, { clientX: 100 + 224, clientY: 50 + 117, pointerId: 1 });
    fireEvent.pointerMove(box, { clientX: 100 + 300, clientY: 50 + 160, pointerId: 1 });
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.pointerUp(box, { clientX: 100 + 320, clientY: 50 + 180, pointerId: 1 });
    expect(onCommit).toHaveBeenCalledTimes(1);
    const r = onCommit.mock.calls[0]![0] as { x: number; y: number; w: number; h: number };
    expect(r.x).toBeCloseTo(0.7, 3);
    expect(r.y).toBeCloseTo(0.65, 3);
    expect(r.w).toBeCloseTo(0.3, 3);
    expect(r.h).toBeCloseTo(0.35, 3);
  });

  it('lecture seule : aucun tracé', () => {
    const onCommit = vi.fn();
    render(<CropPicker crop={{ x: 0, y: 0, w: 1, h: 1 }} disabled onCommit={onCommit} />);
    const box = screen.getByTestId('crop-picker');
    fireEvent.pointerDown(box, { clientX: 1, clientY: 1 });
    fireEvent.pointerUp(box, { clientX: 5, clientY: 5 });
    expect(onCommit).not.toHaveBeenCalled();
  });
});

describe('calques : dupliquer, ajouter une cam', () => {
  const layer = {
    id: 'calque-1',
    role: 'gameplay' as const,
    crop: { x: 0, y: 0, w: 1, h: 1 },
    frame: { x: 0, y: 0.35, w: 1, h: 0.65 },
    z: 0,
  };

  it('copie indépendante, décalée sans sortir du 9:16, au-dessus', () => {
    const d = duplicateLayer(layer, 'calque-2', 1);
    expect(d).toMatchObject({ id: 'calque-2', role: 'gameplay', z: 1, crop: layer.crop });
    expect(d.frame.x + d.frame.w).toBeLessThanOrEqual(1);
    expect(d.frame.y + d.frame.h).toBeLessThanOrEqual(1);
    d.crop.x = 0.5;
    expect(layer.crop.x).toBe(0);
  });

  it('calque cam valide pour le schéma du projet (rectangles dans l’image)', () => {
    const cam = newCamLayer('calque-cam', 2);
    expect(cam.role).toBe('facecam');
    for (const r of [cam.crop, cam.frame]) {
      expect(r.x + r.w).toBeLessThanOrEqual(1);
      expect(r.y + r.h).toBeLessThanOrEqual(1);
    }
    expect(MAX_LAYERS).toBe(4);
  });
});
