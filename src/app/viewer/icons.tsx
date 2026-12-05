import React from 'react';

/**
 * Inline SVG icons of the viewer (Phase 1H / H2b.1).
 *
 * The toolbar, the sidebar and the dialogs used emoji and symbol characters as icons
 * (💾 🌐 🗑 ➕ ✂ ☰ ↶ ↷ ↻ ↺ ↑ ↓ ▶ ▼ ✕). None of them is in the UI font, so the first
 * layout that showed them made Chrome search the system for a fallback font for each
 * one: a trace of the viewer coming up (CPU 4×) spent ~110 ms of a 126 ms Layout in
 * `FontCache::FallbackFontForCharacter` and font loading, one long task of 62–80 ms
 * (the CI failure of `viewer.spec.ts` at 3c48a05). SVG needs no font, and it looks the
 * same on every system.
 */
export type IconName =
  | 'menu'
  | 'undo'
  | 'redo'
  | 'rotateCw'
  | 'rotateCcw'
  | 'trash'
  | 'arrowUp'
  | 'arrowDown'
  | 'plus'
  | 'scissors'
  | 'save'
  | 'globe'
  | 'chevronRight'
  | 'chevronDown'
  | 'close'
  | 'info'
  | 'warning';

/** Path data on a 24 x 24 grid, drawn as strokes */
const PATHS: Record<IconName, string> = {
  menu: 'M4 6h16M4 12h16M4 18h16',
  undo: 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  redo: 'M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13',
  rotateCw: 'M21 4v6h-6M20.5 10A8.5 8.5 0 1 0 19 17',
  rotateCcw: 'M3 4v6h6M3.5 10A8.5 8.5 0 1 1 5 17',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  arrowUp: 'M12 20V4M5 11l7-7 7 7',
  arrowDown: 'M12 4v16M5 13l7 7 7-7',
  plus: 'M12 5v14M5 12h14',
  scissors:
    'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM20 4L8.1 15.9M14.5 14.5L20 20M8.1 8.1L12 12',
  save: 'M5 3h11l3 3v15H5zM8 3v5h7V3M8 21v-7h8v7',
  globe:
    'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9S14.5 18.5 12 21M12 3C9.5 5.5 8.2 8.5 8.2 12s1.3 6.5 3.8 9',
  chevronRight: 'M9 5l7 7-7 7',
  chevronDown: 'M5 9l7 7 7-7',
  close: 'M6 6l12 12M18 6L6 18',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v6M12 7.5v.5',
  warning: 'M12 3L2 20h20zM12 10v4M12 17v.5',
};

export interface IconProps {
  name: IconName;
  /** Edge length; defaults to the font size of the text around it */
  size?: number | string;
  style?: React.CSSProperties;
}

/** A stroke icon in the current text colour, hidden from assistive technology (the button has a title or text). */
export const Icon: React.FC<IconProps> = ({ name, size = '1em', style }) => (
  <svg
    data-icon={name}
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    style={{ display: 'inline-block', verticalAlign: '-0.125em', flexShrink: 0, ...style }}
  >
    <path d={PATHS[name]} />
  </svg>
);
