import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGING_STEP,
  PRIORITY,
  RequestQueue,
  type QueueEntry,
} from '../../src/workers/request-queue';

/** Phase 1H / H2b: the worker's request queue (priority, generations, no starvation). */

function setup(agingStep?: number) {
  const dropped: string[] = [];
  const q = new RequestQueue<string>({ onDrop: (v) => dropped.push(v), agingStep });
  const drain = () => {
    const out: string[] = [];
    for (let v = q.shift(); v !== undefined; v = q.shift()) out.push(v);
    return out;
  };
  return { q, dropped, drain };
}

const tile = (
  value: string,
  generation: number,
  visible = true,
  docId = 'a'
): QueueEntry<string> => ({
  value,
  priority: visible ? PRIORITY.visibleTile : PRIORITY.edgeTile,
  docId,
  generation,
});

describe('H2b: RequestQueue', () => {
  it('takes document work, on-screen tiles, page sizes, edge tiles, thumbnails in that order', () => {
    const { q, drain } = setup();
    q.push({ value: 'thumb', priority: PRIORITY.thumbnail, docId: 'a' });
    q.push(tile('edge', 1, false));
    q.push({ value: 'sizes', priority: PRIORITY.pageSizes, docId: 'a' });
    q.push(tile('visible', 1));
    q.push({ value: 'open', priority: PRIORITY.document });
    expect(drain()).toEqual(['open', 'visible', 'sizes', 'edge', 'thumb']);
  });

  it('keeps arrival order within a priority class', () => {
    const { q, drain } = setup();
    for (const v of ['v1', 'v2', 'v3']) q.push(tile(v, 1));
    expect(drain()).toEqual(['v1', 'v2', 'v3']);
  });

  it('drops queued tiles of an older generation when a newer one arrives, and answers each', () => {
    const { q, dropped, drain } = setup();
    q.push(tile('old-1', 1));
    q.push(tile('old-2', 1, false));
    q.push(tile('other-doc', 1, true, 'b'));
    q.push({ value: 'thumb', priority: PRIORITY.thumbnail, docId: 'a' }); // no generation: kept
    q.push(tile('new', 2));
    expect(dropped).toEqual(['old-1', 'old-2']);
    // A late request of the old generation is dropped on arrival
    q.push(tile('late-old', 1));
    expect(dropped).toEqual(['old-1', 'old-2', 'late-old']);
    expect(drain()).toEqual(['other-doc', 'new', 'thumb']);
  });

  it('a request of the current generation is never dropped', () => {
    const { q, dropped, drain } = setup();
    q.push(tile('a', 3));
    q.push(tile('b', 3));
    expect(dropped).toEqual([]);
    expect(drain()).toEqual(['a', 'b']);
  });

  it('every request is answered exactly once: handled or dropped', () => {
    const { q, dropped } = setup();
    const handled: string[] = [];
    let n = 0;
    for (let g = 1; g <= 20; g++) {
      for (let k = 0; k < 5; k++) q.push(tile(`g${g}-${k}`, g, k % 2 === 0));
      if (g % 3 === 0) q.push({ value: `thumb${g}`, priority: PRIORITY.thumbnail, docId: 'a' });
      n += g % 3 === 0 ? 6 : 5;
      const v = q.shift();
      if (v !== undefined) handled.push(v);
    }
    for (let v = q.shift(); v !== undefined; v = q.shift()) handled.push(v);
    const all = [...handled, ...dropped];
    expect(all).toHaveLength(n);
    expect(new Set(all).size).toBe(n);
    expect(q.size).toBe(0);
  });

  it('a thumbnail is not starved by a never-ending stream of on-screen tiles', () => {
    const { q } = setup();
    q.push({ value: 'thumb', priority: PRIORITY.thumbnail, docId: 'a' });
    let servedAt = -1;
    for (let i = 0; i < 1000 && servedAt < 0; i++) {
      q.push(tile(`t${i}`, 1));
      if (q.shift() === 'thumb') servedAt = i;
    }
    expect(servedAt).toBeGreaterThan(0); // tiles go first for a while...
    // ...but the thumbnail waits a bounded number of turns (priority gap * aging step)
    expect(servedAt).toBeLessThanOrEqual(
      (PRIORITY.thumbnail - PRIORITY.visibleTile) * DEFAULT_AGING_STEP
    );
  });

  it('an edge tile is not starved by on-screen tiles either', () => {
    const { q } = setup(4);
    q.push(tile('edge', 1, false));
    let servedAt = -1;
    for (let i = 0; i < 1000 && servedAt < 0; i++) {
      q.push(tile(`t${i}`, 1));
      if (q.shift() === 'edge') servedAt = i;
    }
    expect(servedAt).toBeGreaterThan(0);
    expect(servedAt).toBeLessThanOrEqual((PRIORITY.edgeTile - PRIORITY.visibleTile) * 4);
  });

  it('closing a document answers all its queued requests and keeps the others', () => {
    const { q, dropped, drain } = setup();
    q.push(tile('a-tile', 1));
    q.push({ value: 'a-thumb', priority: PRIORITY.thumbnail, docId: 'a' });
    q.push({ value: 'a-sizes', priority: PRIORITY.pageSizes, docId: 'a' });
    q.push(tile('b-tile', 1, true, 'b'));
    expect(q.dropDocument('a')).toBe(3);
    expect(dropped).toEqual(['a-tile', 'a-thumb', 'a-sizes']);
    expect(drain()).toEqual(['b-tile']);
    // A new document with the same id starts from no generation
    q.push(tile('a-again', 1));
    expect(drain()).toEqual(['a-again']);
  });
});
