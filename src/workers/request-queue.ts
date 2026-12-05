/**
 * Phase 1H / H2b: order of the worker's work (ADR-002, part 2).
 *
 * Until H2b the worker handled messages in arrival order. Now every request waits in
 * this queue and the worker takes the most important one each time it is free:
 *
 * - by priority class (lower number first): document work (open, close, export),
 *   on-screen tiles, page sizes, edge tiles (viewport margin), thumbnails;
 * - in arrival order within a class;
 * - aging: each time a request is passed over for a more important one it moves
 *   closer to the front (one class per `agingStep` passes), so a steady stream of
 *   tiles can delay a thumbnail but never starve it;
 * - tile requests carry the render generation of their document (it grows on zoom
 *   and page edits). A request older than the newest generation seen for its document
 *   is dropped without rendering, when it arrives late or when a newer one comes in.
 *   Every dropped request is handed to `onDrop`, which must answer it: the main
 *   thread waits for one answer per request.
 */

export const PRIORITY = {
  /** DOC_OPEN, DOC_CLOSE, DOC_EXPORT_PAGES: the user waits for them, and they are rare */
  document: 0,
  visibleTile: 1,
  /** DOC_PAGE_SIZES: the page layout; may be split into slices (see the worker) */
  pageSizes: 2,
  edgeTile: 3,
  thumbnail: 4,
} as const;

export type Priority = (typeof PRIORITY)[keyof typeof PRIORITY];

/** Passes after which a waiting request moves up one priority class */
export const DEFAULT_AGING_STEP = 8;

export interface QueueEntry<T> {
  value: T;
  priority: Priority;
  /** Tiles only: the request is dropped once a newer generation of `docId` is seen */
  docId?: string;
  generation?: number;
}

interface Slot<T> extends QueueEntry<T> {
  seq: number;
  /** `served` when the entry was queued */
  servedAtPush: number;
}

export interface RequestQueueOptions<T> {
  /** Called once for every dropped request; must answer it */
  onDrop: (value: T) => void;
  agingStep?: number;
}

export class RequestQueue<T> {
  private items: Slot<T>[] = [];
  private seq = 0;
  /** Requests taken out of the queue so far (the clock of the aging) */
  private served = 0;
  private readonly newestGeneration = new Map<string, number>();
  private readonly onDrop: (value: T) => void;
  private readonly agingStep: number;

  constructor(options: RequestQueueOptions<T>) {
    this.onDrop = options.onDrop;
    this.agingStep = Math.max(1, options.agingStep ?? DEFAULT_AGING_STEP);
  }

  get size(): number {
    return this.items.length;
  }

  push(entry: QueueEntry<T>): void {
    const { docId, generation } = entry;
    if (docId !== undefined && generation !== undefined) {
      const newest = this.newestGeneration.get(docId) ?? -Infinity;
      if (generation < newest) {
        this.onDrop(entry.value);
        return;
      }
      if (generation > newest) {
        this.newestGeneration.set(docId, generation);
        this.dropOlderThan(docId, generation);
      }
    }
    this.items.push({ ...entry, seq: this.seq++, servedAtPush: this.served });
  }

  /** The next request to handle, or undefined when the queue is empty. */
  shift(): T | undefined {
    let best = -1;
    let bestRank = Infinity;
    let bestSeq = Infinity;
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i] as Slot<T>;
      const passed = this.served - it.servedAtPush;
      const rank = it.priority - Math.floor(passed / this.agingStep);
      if (rank < bestRank || (rank === bestRank && it.seq < bestSeq)) {
        best = i;
        bestRank = rank;
        bestSeq = it.seq;
      }
    }
    if (best < 0) return undefined;
    const [slot] = this.items.splice(best, 1);
    this.served++;
    return slot?.value;
  }

  /** Drops every queued request of `docId` (document closed); returns how many. */
  dropDocument(docId: string): number {
    const keep: Slot<T>[] = [];
    const dropped: Slot<T>[] = [];
    for (const it of this.items) (it.docId === docId ? dropped : keep).push(it);
    this.items = keep;
    this.newestGeneration.delete(docId);
    for (const it of dropped) this.onDrop(it.value);
    return dropped.length;
  }

  /** True when a newer generation of the request's document has been seen. */
  isStale(entry: Pick<QueueEntry<T>, 'docId' | 'generation'>): boolean {
    if (entry.docId === undefined || entry.generation === undefined) return false;
    return entry.generation < (this.newestGeneration.get(entry.docId) ?? -Infinity);
  }

  private dropOlderThan(docId: string, generation: number): void {
    const keep: Slot<T>[] = [];
    const dropped: Slot<T>[] = [];
    for (const it of this.items) {
      const old = it.docId === docId && it.generation !== undefined && it.generation < generation;
      (old ? dropped : keep).push(it);
    }
    if (dropped.length === 0) return;
    this.items = keep;
    for (const it of dropped) this.onDrop(it.value);
  }
}
