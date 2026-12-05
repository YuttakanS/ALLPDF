import { describe, expect, it } from 'vitest';
import { createWorkerDispatcher } from '../../src/workers/pdf.worker';
import type { WorkerAction, WorkerResponseEnvelope } from '../../src/shared/protocol';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';

/**
 * Phase 1H / H2b.1 (Reviewer N1): a reply that cannot be posted must not stop the
 * worker queue. The request gets an error reply and the requests after it are answered.
 */
describe('worker queue: a reply that cannot be posted', () => {
  it('is answered with an error and the next request is answered too', async () => {
    const replies: WorkerResponseEnvelope[] = [];
    const waiting = new Map<string, () => void>();
    let failNext = 0;
    const dispatcher = createWorkerDispatcher((reply) => {
      // Like postMessage refusing a transfer (DataCloneError)
      if (failNext > 0) {
        failNext--;
        throw new Error('DataCloneError: the object could not be cloned');
      }
      replies.push(reply);
      waiting.get(reply.id)?.();
    });
    const send = (id: string, action: WorkerAction, payload: unknown) =>
      new Promise<void>((resolve) => {
        waiting.set(id, resolve);
        dispatcher.receive({ id, action, payload });
      });

    await send('open', 'DOC_OPEN', { docId: 'n1', buffer: createSyntheticPdf({ pageCount: 3 }) });
    failNext = 1;
    // Both are queued at once: the first reply throws, the second must still come
    const sizes = send('sizes', 'DOC_PAGE_SIZES', { docId: 'n1' });
    const close = send('close', 'DOC_CLOSE', { docId: 'n1' });
    await Promise.race([
      Promise.all([sizes, close]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('queue stopped')), 5_000)),
    ]);

    const sizesReply = replies.find((r) => r.id === 'sizes');
    expect(sizesReply?.success).toBe(false);
    expect(sizesReply?.error?.message).toContain('DataCloneError');
    expect(replies.find((r) => r.id === 'close')?.success).toBe(true);
    expect(dispatcher.pending).toBe(0);
  });
});
