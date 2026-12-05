import type { PageEntry } from '../../engine/page-model';
import type { PageSize } from '../../shared/protocol';
import { MOBILE_MAX_WIDTH, PAGE_GAP } from '../viewer/constants';
import type { ViewerState } from './session-store';

/**
 * Phase 1H / H1a: memoized selectors over ViewerState. Each returns the same
 * reference while its inputs are unchanged, so `useSessionSelector` re-renders a
 * component only when its slice really changes.
 */

export interface PageLayout {
  index: number;
  entry: PageEntry;
  top: number;
  width: number;
  height: number;
  size: PageSize;
}

const DEFAULT_SIZE: PageSize = { width: 612, height: 792, rotate: 0 };
const EMPTY_PAGES: PageEntry[] = [];

/** Single-entry memo: recomputes only when one of the inputs changes identity. */
function memo<A extends unknown[], R>(compute: (...args: A) => R): (...args: A) => R {
  let lastArgs: A | null = null;
  let lastResult: R;
  return (...args: A): R => {
    if (lastArgs && lastArgs.length === args.length && lastArgs.every((a, i) => Object.is(a, args[i]))) {
      return lastResult;
    }
    lastArgs = args;
    lastResult = compute(...args);
    return lastResult;
  };
}

const activePagesMemo = memo((_session: ViewerState['session'], _version: number) =>
  _session ? _session.pageModel.getActivePages() : EMPTY_PAGES
);

export function selectActivePages(state: ViewerState): PageEntry[] {
  return activePagesMemo(state.session, state.modelVersion);
}

export function selectActivePageCount(state: ViewerState): number {
  return selectActivePages(state).length;
}

const activeIdsMemo = memo((pages: PageEntry[]) => pages.map((p) => p.id));

export function selectActivePageIds(state: ViewerState): string[] {
  return activeIdsMemo(selectActivePages(state));
}

const layoutsMemo = memo(
  (pages: PageEntry[], sizes: ViewerState['pageSizes'], zoom: number): PageLayout[] => {
    let top = 0;
    return pages.map((entry, index) => {
      const size = sizes.get(`${entry.sourceDocId}:${entry.sourcePageIndex}`) || DEFAULT_SIZE;
      const isRotatedQuarter = entry.rotationDelta === 90 || entry.rotationDelta === 270;
      const width = (isRotatedQuarter ? size.height : size.width) * zoom;
      const height = (isRotatedQuarter ? size.width : size.height) * zoom;
      const layout = { index, entry, top, width, height, size };
      top += height + PAGE_GAP;
      return layout;
    });
  }
);

/** Vertical layout of all active pages, honouring mixed sizes and quarter rotations. */
export function selectPageLayouts(state: ViewerState): PageLayout[] {
  return layoutsMemo(selectActivePages(state), state.pageSizes, state.zoom);
}

export function selectTotalHeight(state: ViewerState): number {
  const layouts = selectPageLayouts(state);
  const last = layouts[layouts.length - 1];
  return last ? last.top + last.height : 0;
}

const selectedIndicesMemo = memo((pages: PageEntry[], selected: ReadonlySet<string>) => {
  const indices: number[] = [];
  pages.forEach((p, idx) => {
    if (selected.has(p.id)) indices.push(idx);
  });
  return indices;
});

export function selectSelectedActiveIndices(state: ViewerState): number[] {
  return selectedIndicesMemo(selectActivePages(state), state.selectedPageIds);
}

const docIdsMemo = memo((_session: ViewerState['session'], _version: number) =>
  _session ? _session.pageModel.getDocumentIds() : []
);

export function selectDocumentIds(state: ViewerState): string[] {
  return docIdsMemo(state.session, state.modelVersion);
}

export function selectCanUndo(state: ViewerState): boolean {
  return state.session ? state.session.pageModel.canUndo : false;
}

export function selectCanRedo(state: ViewerState): boolean {
  return state.session ? state.session.pageModel.canRedo : false;
}

export function selectIsMobile(state: ViewerState): boolean {
  return state.viewportWidth <= MOBILE_MAX_WIDTH;
}

/** Page whose box contains the viewport centre, or undefined. */
export function findLayoutAt(layouts: PageLayout[], y: number): PageLayout | undefined {
  return layouts.find((l) => y >= l.top && y <= l.top + l.height);
}
