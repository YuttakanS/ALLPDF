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
  /**
   * H2b.1: the real size of the page is known. Until then the page is laid out at
   * DEFAULT_SIZE but asks for no tiles: tiles asked with the default size were
   * rendered again at the real size (Reviewer S1, A4 1.16-1.30 renders per tile).
   */
  sizeKnown: boolean;
}

/** Size of a page until its real size arrives (Letter) */
export const DEFAULT_SIZE: PageSize = { width: 612, height: 792, rotate: 0 };
const EMPTY_PAGES: PageEntry[] = [];

/** Single-entry memo: recomputes only when one of the inputs changes identity. */
function memo<A extends unknown[], R>(compute: (...args: A) => R): (...args: A) => R {
  let lastArgs: A | null = null;
  let lastResult: R;
  return (...args: A): R => {
    if (
      lastArgs &&
      lastArgs.length === args.length &&
      lastArgs.every((a, i) => Object.is(a, args[i]))
    ) {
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
      const known = sizes.get(`${entry.sourceDocId}:${entry.sourcePageIndex}`);
      const size = known ?? DEFAULT_SIZE;
      const isRotatedQuarter = entry.rotationDelta === 90 || entry.rotationDelta === 270;
      const width = (isRotatedQuarter ? size.height : size.width) * zoom;
      const height = (isRotatedQuarter ? size.width : size.height) * zoom;
      const layout = { index, entry, top, width, height, size, sizeKnown: known !== undefined };
      top += height + PAGE_GAP;
      return layout;
    });
  }
);

/** Vertical layout of all active pages, honouring mixed sizes and quarter rotations. */
export function selectPageLayouts(state: ViewerState): PageLayout[] {
  return layoutsMemo(selectActivePages(state), state.pageSizes, state.zoom);
}

const maxWidthMemo = memo((layouts: PageLayout[]) =>
  layouts.reduce((m, l) => Math.max(m, l.width), 0)
);

/** H2b.1: width of the widest displayed page (CSS px); the page list is at least this wide. */
export function selectMaxPageWidth(state: ViewerState): number {
  return maxWidthMemo(selectPageLayouts(state));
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

/**
 * Page whose box contains `y` (the viewport centre), or undefined when `y` is in a gap
 * or outside the document. Phase 1H / H2a: binary search; layouts are sorted by `top`
 * and do not overlap.
 */
export function findLayoutAt(layouts: PageLayout[], y: number): PageLayout | undefined {
  let lo = 0;
  let hi = layouts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const l = layouts[mid]!;
    if (y < l.top) hi = mid - 1;
    else if (y > l.top + l.height) lo = mid + 1;
    else return l;
  }
  return undefined;
}

/**
 * Phase 1H / H2a: index range [start, end) of the pages that overlap [top, bottom]
 * (a page touching an edge counts), found by binary search.
 */
export function findLayoutRange(
  layouts: PageLayout[],
  top: number,
  bottom: number
): [number, number] {
  // First page whose bottom edge is at or below `top`
  let lo = 0;
  let hi = layouts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const l = layouts[mid]!;
    if (l.top + l.height < top) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  // First page that starts below `bottom`
  hi = layouts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (layouts[mid]!.top <= bottom) lo = mid + 1;
    else hi = mid;
  }
  return [start, lo];
}
