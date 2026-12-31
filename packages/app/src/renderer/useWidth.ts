import { useState } from 'react';
import { stored } from './lib.js';

/** What the rest of the window keeps, so rows stay readable next to a wide panel. */
const REST = 360;

/** The width of a panel on the right, dragged by its left edge. A double-click on the edge gives the first width back. */
export function useWidth(key: string, start: number, min: number) {
  const [width, setWidth] = useState<number>(() => stored(key, start));
  const keep = (w: number) => { setWidth(w); localStorage.setItem(key, JSON.stringify(w)); };
  /** The panel's real width and the most it can have. A small window can hold it below the saved width. */
  const room = (from: Element) => {
    const panel = from.closest('aside')!;
    const now = panel.getBoundingClientRect().width;
    return { now, max: Math.max(min, now + (panel.previousElementSibling?.getBoundingClientRect().width ?? 0) - REST) };
  };
  const wide = width > start * 1.4;
  return {
    width,
    wide,
    toggle: (e: React.MouseEvent) => keep(wide ? start : Math.min(room(e.currentTarget).max, 720)),
    grip: {
      role: 'separator', 'aria-orientation': 'vertical' as const, 'aria-label': 'Resize the row panel', 'aria-valuenow': Math.round(width), 'aria-valuemin': min, tabIndex: 0, title: 'Drag to resize, double-click to reset',
      onDoubleClick: () => keep(start),
      onKeyDown: (e: React.KeyboardEvent) => {
        const step = { ArrowLeft: 24, ArrowRight: -24 }[e.key];
        if (!step) return;
        e.preventDefault();
        const { now, max } = room(e.currentTarget);
        keep(Math.max(min, Math.min(max, now + step)));
      },
      onPointerDown: (e: React.PointerEvent) => {
        e.preventDefault();
        const { now, max } = room(e.currentTarget);
        const x = e.clientX;
        let next: number | null = null;
        const move = (m: PointerEvent) => { next = Math.round(Math.max(min, Math.min(max, now + x - m.clientX))); setWidth(next); };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', () => { window.removeEventListener('pointermove', move); if (next !== null) keep(next); }, { once: true });
      },
    },
  };
}
