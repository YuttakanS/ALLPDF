import { createContext, useContext, useSyncExternalStore } from 'react';
import type { PdfDocument } from '../../engine';
import { PageListModel } from '../../engine/page-model';
import type { PageSize } from '../../shared/protocol';
import type { ShownExportWarning } from '../errors/export-warnings';
import {
  DEFAULT_ZOOM,
  FIT_PAGE_MARGIN,
  FIT_WIDTH_MARGIN,
  MAX_ZOOM,
  MIN_ZOOM,
  MOBILE_MAX_WIDTH,
  PAGE_GAP,
  ZOOM_STEP,
} from '../viewer/constants';
import { TileCache } from '../viewer/tile-cache';
import { TileScheduler } from '../viewer/tile-scheduler';
import type { ToastItem } from '../viewer/ToastContainer';
import {
  DEFAULT_SIZE,
  findLayoutAt,
  findLayoutRange,
  selectActivePageIds,
  selectActivePages,
  selectPageLayouts,
  type PageLayout,
} from './selectors';

/**
 * Phase 1H / H1a: document session store.
 *
 * One session = one primary document opened by the user plus any documents merged
 * into it. A session owns its page model (with undo history), selection, tile cache
 * and thumbnail cache. Opening a new file ends the session: every document of the
 * old session is closed in the worker and all state returns to its defaults.
 *
 * Components read it with `useSyncExternalStore` through `useSessionSelector`, so each
 * component re-renders only when the slice it selects changes.
 */

export const TILE_CACHE_BYTES = 128 * 1024 * 1024;
/** H3: ceiling of the thumbnail bitmaps of a session (about 290 thumbnails of 99 x 140 px) */
export const THUMBNAIL_CACHE_BYTES = 16 * 1024 * 1024;

export interface DocumentMeta {
  /** File name, or null when the document has no file (demo); UI shows a generic label. */
  name: string | null;
  pageCount: number;
  /** H3: size of the file in bytes, when known (counted against MAX_SESSION_BYTES) */
  bytes?: number;
}

/** Objects owned by one session. The reference changes only when a new session starts. */
export interface Session {
  readonly id: number;
  readonly primaryDoc: PdfDocument;
  readonly pageModel: PageListModel;
  readonly tileCache: TileCache;
  /** Phase 1H / H2a: the only way pages ask for tiles (one request per tile key) */
  readonly tileScheduler: TileScheduler;
  /**
   * Thumbnail bitmaps keyed by `${docId}_thumb_${pageIndex}`. H3: least recently used
   * first out, at most THUMBNAIL_CACHE_BYTES; a bitmap that leaves is closed.
   */
  readonly thumbnailCache: TileCache;
}

export interface ViewerState {
  session: Session | null;
  docs: ReadonlyMap<string, PdfDocument>;
  docMeta: Readonly<Record<string, DocumentMeta>>;
  pageSizes: ReadonlyMap<string, PageSize>;
  /** Increments on every page model change (rotate, delete, move, merge, undo, collapse). */
  modelVersion: number;
  /** Render generation: increments on zoom and on page model changes. */
  generation: number;
  zoom: number;
  scrollTop: number;
  viewportWidth: number;
  viewportHeight: number;
  currentPageId: string | null;
  pageInput: string;
  selectedPageIds: ReadonlySet<string>;
  lastSelectedId: string | null;
  tileRenderCount: number;
  showSidebar: boolean;
  showSplitDialog: boolean;
  showHelpDialog: boolean;
  exportWarnings: ShownExportWarning[] | null;
  toasts: ToastItem[];
  isBusy: boolean;
  busyMessage: string;
}

export interface OpenSessionOptions {
  initialZoom?: number;
  initialPageModel?: PageListModel;
  /** Size of the file in bytes */
  bytes?: number;
}

const EMPTY_DOCS: ReadonlyMap<string, PdfDocument> = new Map();
const EMPTY_SIZES: ReadonlyMap<string, PageSize> = new Map();
const EMPTY_SELECTION: ReadonlySet<string> = new Set();

export function initialViewerState(): ViewerState {
  return {
    session: null,
    docs: EMPTY_DOCS,
    docMeta: {},
    pageSizes: EMPTY_SIZES,
    modelVersion: 0,
    generation: 1,
    zoom: DEFAULT_ZOOM,
    scrollTop: 0,
    viewportWidth: 1000,
    viewportHeight: 800,
    currentPageId: null,
    pageInput: '1',
    selectedPageIds: EMPTY_SELECTION,
    lastSelectedId: null,
    tileRenderCount: 0,
    showSidebar: true,
    showSplitDialog: false,
    showHelpDialog: false,
    exportWarnings: null,
    toasts: [],
    isBusy: false,
    busyMessage: '',
  };
}

export const TOAST_DURATION_MS = 3000;
/** Warnings and errors say why something did not happen: they stay long enough to be read */
export const WARNING_TOAST_DURATION_MS = 8000;

export class SessionStore {
  private state: ViewerState = initialViewerState();
  private readonly listeners = new Set<() => void>();
  private nextSessionId = 1;
  private unsubscribeModel: (() => void) | null = null;
  private readonly toastTimers = new Set<ReturnType<typeof setTimeout>>();
  private scrollContainer: HTMLElement | null = null;
  /** Scroll position asked for by the last zoom, until the viewport applies it */
  private pendingScroll: { top: number; centerX: number } | null = null;
  /** Bytes of files being merged right now (see reserveBytes) */
  private reservedBytes = 0;
  /** H3: documents of the session that the page model has referred to at some time */
  private readonly attachedDocs = new Set<string>();

  constructor() {
    if (__ALLPDF_METRICS__ && typeof window !== 'undefined') {
      // Dev/test only (metrics build): sizes of the session's caches
      const w = window as unknown as { __ALLPDF_DEBUG__?: Record<string, unknown> };
      w.__ALLPDF_DEBUG__ = Object.assign(w.__ALLPDF_DEBUG__ ?? {}, {
        caches: () => {
          const s = this.state.session;
          return {
            thumbnailCacheBytes: s?.thumbnailCache.bytesUsed ?? 0,
            thumbnailCount: s?.thumbnailCache.size ?? 0,
            thumbnailMaxBytes: THUMBNAIL_CACHE_BYTES,
            tileBytes: s?.tileCache.bytesUsed ?? 0,
            openDocs: this.state.docs.size,
          };
        },
      });
    }
  }

  // ---- external store contract -------------------------------------------

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getState = (): ViewerState => this.state;

  /** Applies a patch; listeners run only when at least one field changed. */
  setState(patch: Partial<ViewerState>): void {
    let changed = false;
    for (const key of Object.keys(patch) as Array<keyof ViewerState>) {
      if (!Object.is(this.state[key], patch[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  get session(): Session | null {
    return this.state.session;
  }

  // ---- session lifecycle -------------------------------------------------

  /**
   * Ends the current session (closing its documents in the worker) and starts a new
   * one for `doc`. The state switch is synchronous; the returned promise resolves when
   * the old documents are closed.
   */
  openSession(
    doc: PdfDocument,
    name: string | null,
    options: OpenSessionOptions = {}
  ): Promise<void> {
    const closing = this.teardown();

    const pageModel =
      options.initialPageModel ?? PageListModel.fromDocument(doc.docId, doc.pageCount);
    const tileCache = new TileCache(TILE_CACHE_BYTES);
    const session: Session = {
      id: this.nextSessionId++,
      primaryDoc: doc,
      pageModel,
      tileCache,
      tileScheduler: new TileScheduler(tileCache, {
        onTileRendered: () => {
          if (this.state.session === session) this.incrementTileRenderCount();
        },
      }),
      thumbnailCache: new TileCache(THUMBNAIL_CACHE_BYTES),
    };

    this.unsubscribeModel = pageModel.subscribe(() => this.onModelChange(session));

    const first = pageModel.getActivePages()[0];
    this.setState({
      ...initialViewerState(),
      // Measured sizes belong to the window, not to the document
      viewportWidth: this.state.viewportWidth,
      viewportHeight: this.state.viewportHeight,
      showSidebar: this.state.viewportWidth > MOBILE_MAX_WIDTH,
      session,
      zoom: options.initialZoom ?? DEFAULT_ZOOM,
      docs: new Map([[doc.docId, doc]]),
      docMeta: { [doc.docId]: { name, pageCount: doc.pageCount, bytes: options.bytes } },
      currentPageId: first ? first.id : null,
    });

    this.loadDocSizes(doc).catch((err: unknown) =>
      console.error('Failed to load page sizes:', err)
    );
    return closing;
  }

  /**
   * Ends the current session: closes every document it opened (including merged and
   * removed ones), frees cached bitmaps and resets all state. Safe to call twice.
   */
  endSession(): Promise<void> {
    if (!this.state.session) return Promise.resolve();
    const closing = this.teardown();
    this.setState({
      ...initialViewerState(),
      viewportWidth: this.state.viewportWidth,
      viewportHeight: this.state.viewportHeight,
    });
    return closing;
  }

  /** Releases the current session's resources without touching the state snapshot. */
  private teardown(): Promise<void> {
    const { session, docs } = this.state;
    if (!session) return Promise.resolve();

    this.unsubscribeModel?.();
    this.unsubscribeModel = null;
    this.attachedDocs.clear();
    for (const timer of this.toastTimers) clearTimeout(timer);
    this.toastTimers.clear();

    // Queued tiles are dropped; tiles still at the worker are closed when they arrive
    session.tileScheduler.dispose();
    session.tileCache.clear();
    session.thumbnailCache.clear();

    const toClose = Array.from(docs.values());
    return Promise.all(
      toClose.map((d) =>
        d.close().catch((err: unknown) => {
          console.error('Failed to close PDF document:', err);
        })
      )
    ).then(() => undefined);
  }

  private onModelChange(session: Session): void {
    if (this.state.session !== session) return;
    const patch: Partial<ViewerState> = {
      modelVersion: this.state.modelVersion + 1,
      generation: this.nextGeneration(),
    };
    if (!this.state.currentPageId) {
      const first = session.pageModel.getActivePages()[0];
      if (first) patch.currentPageId = first.id;
    }
    const unreferenced = this.unreferencedDocs(session);
    if (unreferenced.length > 0) {
      const gone = new Set(unreferenced.map((d) => d.docId));
      const ofGone = (key: string, sep: string) => gone.has(key.slice(0, key.lastIndexOf(sep)));
      patch.docs = new Map([...this.state.docs].filter(([id]) => !gone.has(id)));
      patch.docMeta = Object.fromEntries(
        Object.entries(this.state.docMeta).filter(([id]) => !gone.has(id))
      );
      patch.pageSizes = new Map([...this.state.pageSizes].filter(([key]) => !ofGone(key, ':')));
      session.thumbnailCache.deleteWhere((key) => ofGone(key, '_thumb_'));
      session.tileCache.deleteWhere((key) => gone.has(key.split('|')[1] ?? ''));
    }
    this.setState(patch);
    for (const doc of unreferenced) {
      doc.close().catch((err: unknown) => console.error('Failed to close PDF document:', err));
    }
  }

  /**
   * H3: merged documents that nothing can show again: no page of them is in the page
   * list (deleted pages count, they can be restored) and no undo or redo step can
   * bring one back (the merge was undone and the redo step dropped, or the remove
   * step fell out of the history). They are closed now instead of at the end of the
   * session. Never the primary document, and never a document whose pages have not
   * been added yet (a merge still loading).
   */
  private unreferencedDocs(session: Session): PdfDocument[] {
    const referenced = session.pageModel.getReferencedDocIds();
    for (const id of referenced) this.attachedDocs.add(id);
    const out: PdfDocument[] = [];
    for (const [id, doc] of this.state.docs) {
      if (id === session.primaryDoc.docId || referenced.has(id) || !this.attachedDocs.has(id))
        continue;
      this.attachedDocs.delete(id);
      out.push(doc);
    }
    return out;
  }

  /** Adds a merged document to the session (its pages are added by the caller). */
  registerDocument(doc: PdfDocument, name: string | null, bytes?: number): void {
    if (!this.state.session) return;
    this.setState({
      docs: new Map(this.state.docs).set(doc.docId, doc),
      docMeta: { ...this.state.docMeta, [doc.docId]: { name, pageCount: doc.pageCount, bytes } },
    });
  }

  /**
   * Takes a merged document out of the session again and closes it: for a file that
   * was registered but could not be added (its page sizes cannot be read).
   */
  unregisterDocument(doc: PdfDocument): void {
    if (this.state.docs.get(doc.docId) === doc) {
      const docs = new Map(this.state.docs);
      docs.delete(doc.docId);
      const { [doc.docId]: _gone, ...docMeta } = this.state.docMeta;
      const prefix = `${doc.docId}:`;
      this.setState({
        docs,
        docMeta,
        pageSizes: new Map([...this.state.pageSizes].filter(([key]) => !key.startsWith(prefix))),
      });
      this.attachedDocs.delete(doc.docId);
    }
    doc.close().catch((err: unknown) => console.error('Failed to close PDF document:', err));
  }

  /**
   * Counts `bytes` against the session ceiling while a file is being read and opened
   * (it is registered only after that). Returns the function that ends the hold.
   */
  reserveBytes(bytes: number): () => void {
    this.reservedBytes += bytes;
    let held = true;
    return () => {
      if (held) this.reservedBytes -= bytes;
      held = false;
    };
  }

  /**
   * H3: bytes of the files open in the session (documents closed since do not count)
   * plus the files being merged right now.
   */
  sessionBytes(): number {
    let total = this.reservedBytes;
    for (const meta of Object.values(this.state.docMeta)) total += meta.bytes ?? 0;
    return total;
  }

  /**
   * Loads every page size of `doc` into `pageSizes`. H2b: one DOC_PAGE_SIZES request
   * for the whole document (it was one request per page: 500 for 500 pages); opened
   * and merged documents both come here.
   */
  async loadDocSizes(doc: PdfDocument): Promise<void> {
    const session = this.state.session;
    let sizes: PageSize[];
    try {
      sizes = await doc.pageSizes();
    } catch (err) {
      // The session ended meanwhile (its documents were closed): nothing to do
      if (this.state.session !== session) return;
      // H2b.1: pages wait for their size before asking for tiles; without sizes they
      // are drawn at the default size rather than not at all
      const next = new Map(this.state.pageSizes);
      for (let i = 0; i < doc.pageCount; i++) next.set(`${doc.docId}:${i}`, DEFAULT_SIZE);
      this.setState({ pageSizes: next });
      throw err;
    }
    if (this.state.session !== session) return;
    const next = new Map(this.state.pageSizes);
    sizes.forEach((size, i) => next.set(`${doc.docId}:${i}`, size));
    this.setState({ pageSizes: next });
  }

  // ---- viewport ------------------------------------------------------------

  attachScrollContainer(el: HTMLElement | null): void {
    this.scrollContainer = el;
  }

  get scrollElement(): HTMLElement | null {
    return this.scrollContainer;
  }

  setViewportSize(width: number, height: number): void {
    const patch: Partial<ViewerState> = { viewportWidth: width, viewportHeight: height };
    // Auto-collapse the sidebar whenever the width changes to a mobile width
    if (width !== this.state.viewportWidth && width > 0 && width <= MOBILE_MAX_WIDTH) {
      patch.showSidebar = false;
    }
    this.setState(patch);
  }

  /**
   * H2b.1 (Reviewer S5): zoom keeps the part of the document in view. The point at the
   * top of the view stays at the same place of its page (fraction of the page and the
   * gap after it), and the horizontal centre stays at the same fraction of the width.
   * The new scrollTop goes into the state with the zoom, so the first render at the
   * new zoom already shows the right pages; ViewerViewport moves the element to it
   * (takePendingScroll) once the page list has its new size. Before, scrollTop stayed
   * in CSS px while the pages grew, so zooming in from page 4 showed page 3.
   */
  applyZoom(newZoom: number): void {
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(newZoom * 100) / 100));
    const patch: Partial<ViewerState> = { zoom, generation: this.nextGeneration() };
    const el = this.scrollContainer;
    if (el && this.state.session && zoom !== this.state.zoom) {
      const before = selectPageLayouts(this.state);
      // Top of the view in page-list coordinates (the list starts below the padding)
      const listTop = (el.firstElementChild as HTMLElement | null)?.offsetTop ?? 0;
      // A zoom not yet applied to the element (two zooms before React commits) is the
      // starting point, not the element's old position (Reviewer N2)
      const y = (this.pendingScroll ? this.pendingScroll.top : el.scrollTop) - listTop;
      const at = before[Math.min(findLayoutRange(before, y, y)[0], before.length - 1)];
      const after = selectPageLayouts({ ...this.state, zoom });
      const next = at ? after[at.index] : undefined;
      if (at && next) {
        const fraction = (y - at.top) / (at.height + PAGE_GAP);
        const top = Math.max(0, next.top + fraction * (next.height + PAGE_GAP) + listTop);
        const centerX = this.pendingScroll
          ? this.pendingScroll.centerX
          : el.scrollWidth > 0
            ? (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth
            : 0.5;
        patch.scrollTop = top;
        this.pendingScroll = { top, centerX };
      }
    }
    this.setState(patch);
  }

  /** The scroll position the last zoom asked for, once (ViewerViewport applies it). */
  takePendingScroll(): { top: number; centerX: number } | null {
    const pending = this.pendingScroll;
    this.pendingScroll = null;
    return pending;
  }

  /**
   * H2b: the next render generation. The tile scheduler learns it before the state
   * changes, so every tile requested for the new state carries it; the worker then
   * drops queued tiles of older generations.
   */
  private nextGeneration(): number {
    const generation = this.state.generation + 1;
    this.state.session?.tileScheduler.setGeneration(generation);
    return generation;
  }

  incrementTileRenderCount(): void {
    this.setState({ tileRenderCount: this.state.tileRenderCount + 1 });
  }

  zoomIn(): void {
    this.applyZoom(this.state.zoom + ZOOM_STEP);
  }

  zoomOut(): void {
    this.applyZoom(this.state.zoom - ZOOM_STEP);
  }

  private currentLayout(): PageLayout | undefined {
    const layouts = selectPageLayouts(this.state);
    return layouts.find((l) => l.entry.id === this.state.currentPageId) || layouts[0];
  }

  fitWidth(): void {
    const active = this.currentLayout();
    const width = active ? active.size.width : 612;
    if (width > 0 && this.state.viewportWidth > 0) {
      this.applyZoom((this.state.viewportWidth - FIT_WIDTH_MARGIN) / width);
    }
  }

  fitPage(): void {
    const active = this.currentLayout();
    const height = active ? active.size.height : 792;
    if (height > 0 && this.state.viewportHeight > 0) {
      this.applyZoom((this.state.viewportHeight - FIT_PAGE_MARGIN) / height);
    }
  }

  /** Scroll event of the page viewport: stores scrollTop and tracks the page at the centre. */
  handleScroll(scrollTop: number, clientHeight: number): void {
    const patch: Partial<ViewerState> = { scrollTop };
    const active = findLayoutAt(selectPageLayouts(this.state), scrollTop + clientHeight / 2);
    if (active) {
      patch.currentPageId = active.entry.id;
      patch.pageInput = String(active.index + 1);
    }
    this.setState(patch);
  }

  scrollToPageId(pageId: string): void {
    const layout = selectPageLayouts(this.state).find((l) => l.entry.id === pageId);
    if (layout && this.scrollContainer) {
      this.scrollContainer.scrollTo({ top: layout.top, behavior: 'smooth' });
      this.setState({ currentPageId: pageId, pageInput: String(layout.index + 1) });
    }
  }

  setPageInput(value: string): void {
    this.setState({ pageInput: value });
  }

  /** Jumps to the typed page number, or restores the current number when invalid. */
  submitPageInput(): void {
    const active = selectActivePages(this.state);
    const pageNum = parseInt(this.state.pageInput, 10);
    if (!isNaN(pageNum) && pageNum >= 1 && pageNum <= active.length) {
      const target = active[pageNum - 1];
      if (target) this.scrollToPageId(target.id);
    } else {
      const currentIdx = active.findIndex((p) => p.id === this.state.currentPageId);
      this.setState({ pageInput: String(currentIdx >= 0 ? currentIdx + 1 : 1) });
    }
  }

  // ---- page operations (undoable through the session page model) -----------

  rotate(degrees: 90 | -90 | 180): void {
    this.session?.pageModel.rotatePages(this.getTargetPageIds(), degrees);
  }

  deleteTargets(): void {
    this.session?.pageModel.deletePages(this.getTargetPageIds());
    this.setState({ selectedPageIds: new Set() });
  }

  moveTargets(direction: 'up' | 'down'): void {
    this.session?.pageModel.movePagesRelative(this.getTargetPageIds(), direction);
  }

  undo(): boolean {
    return this.session ? this.session.pageModel.undo() : false;
  }

  redo(): boolean {
    return this.session ? this.session.pageModel.redo() : false;
  }

  removeDocument(docId: string): void {
    // The document stays open in the worker so that undo can bring its pages back;
    // it is closed when its remove step leaves the undo history (unreferencedDocs)
    // or when the session ends.
    this.session?.pageModel.removeDocument(docId);
  }

  setFlag(key: 'showSidebar' | 'showSplitDialog' | 'showHelpDialog', value: boolean): void {
    this.setState({ [key]: value });
  }

  toggleFlag(key: 'showSidebar' | 'showSplitDialog' | 'showHelpDialog'): void {
    this.setState({ [key]: !this.state[key] });
  }

  setBusy(isBusy: boolean, busyMessage?: string): void {
    this.setState(busyMessage === undefined ? { isBusy } : { isBusy, busyMessage });
  }

  setExportWarnings(warnings: ShownExportWarning[] | null): void {
    this.setState({ exportWarnings: warnings });
  }

  // ---- selection -------------------------------------------------------------

  toggleSelect(
    pageId: string,
    isShift: boolean,
    isCtrl: boolean,
    activeIds: readonly string[]
  ): void {
    const { selectedPageIds, lastSelectedId } = this.state;
    const next = new Set(selectedPageIds);
    const patch: Partial<ViewerState> = {};

    if (isShift && lastSelectedId) {
      const fromIdx = activeIds.indexOf(lastSelectedId);
      const toIdx = activeIds.indexOf(pageId);
      if (fromIdx !== -1 && toIdx !== -1) {
        for (let i = Math.min(fromIdx, toIdx); i <= Math.max(fromIdx, toIdx); i++) {
          const id = activeIds[i];
          if (id) next.add(id);
        }
      }
    } else if (isCtrl) {
      if (next.has(pageId)) next.delete(pageId);
      else next.add(pageId);
      patch.lastSelectedId = pageId;
    } else {
      next.clear();
      next.add(pageId);
      patch.lastSelectedId = pageId;
    }
    patch.selectedPageIds = next;
    this.setState(patch);
  }

  selectAll(): void {
    this.setSelection(selectActivePageIds(this.state));
  }

  clearSelection(): void {
    this.setSelection([]);
  }

  setSelection(ids: Iterable<string>): void {
    const next = new Set(ids);
    const prev = this.state.selectedPageIds;
    if (next.size === prev.size && [...next].every((id) => prev.has(id))) return;
    this.setState({ selectedPageIds: next });
  }

  /** Selected pages, or the current page when nothing is selected. */
  getTargetPageIds(): string[] {
    const { selectedPageIds, currentPageId } = this.state;
    if (selectedPageIds.size > 0) return Array.from(selectedPageIds);
    return currentPageId ? [currentPageId] : [];
  }

  // ---- toasts and busy state ----------------------------------------------

  showToast(message: string, type: ToastItem['type'] = 'info'): void {
    const id = `toast_${Date.now()}_${Math.random()}`;
    this.setState({ toasts: [...this.state.toasts, { id, message, type }] });
    const timer = setTimeout(
      () => {
        this.toastTimers.delete(timer);
        this.dismissToast(id);
      },
      type === 'warning' || type === 'error' ? WARNING_TOAST_DURATION_MS : TOAST_DURATION_MS
    );
    this.toastTimers.add(timer);
  }

  dismissToast(id: string): void {
    this.setState({ toasts: this.state.toasts.filter((item) => item.id !== id) });
  }
}

// ---- React bindings ----------------------------------------------------------

export const SessionStoreContext = createContext<SessionStore | null>(null);

export function useSessionStore(): SessionStore {
  const store = useContext(SessionStoreContext);
  if (!store) throw new Error('SessionStoreContext is missing');
  return store;
}

/**
 * Subscribes to one slice of the viewer state. The selector must return a value that
 * keeps the same identity while the slice is unchanged (a field, a primitive, or a
 * memoized derivation from `selectors.ts`).
 */
export function useSessionSelector<T>(selector: (state: ViewerState) => T): T {
  const store = useSessionStore();
  return useSyncExternalStore(store.subscribe, () => selector(store.getState()));
}
