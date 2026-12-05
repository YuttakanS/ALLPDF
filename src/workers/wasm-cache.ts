import { WASM_CACHE_NAME } from '../shared/cache-names';

/** The parts of Cache Storage this module uses (so a test can pass a fake) */
export interface CacheStorageLike {
  open(name: string): Promise<{
    match(url: string): Promise<unknown>;
    add(url: string): Promise<void>;
    keys(): Promise<ReadonlyArray<{ url: string }>>;
    delete(url: string): Promise<boolean>;
  }>;
}

/** `…/mupdf-wasm-Bvf0xebB.wasm` -> `…/mupdf-wasm`: the file without its content hash */
function stemOf(url: string): string {
  return (url.split('?')[0] ?? url).replace(/-[A-Za-z0-9_-]{8}\.wasm$/, '');
}

/**
 * Phase 1H / H5: keeps the engine's WebAssembly file (10.4 MB) for offline use after
 * its first use. It is not fetched when the app is installed: a visitor who opens no
 * PDF never downloads it.
 *
 * The PDF worker calls this once MuPDF has loaded. `resourceUrls` are the URLs the
 * worker has fetched (Resource Timing); the `.wasm` among them is put into the cache
 * the service worker answers `.wasm` requests from. Writing the cache here does not
 * depend on the service worker controlling the page yet, which on a first visit it
 * often does not when the first file is opened. Earlier versions of the same file are
 * removed.
 *
 * Returns the URL kept, or null when there is nothing to do. Never throws: offline
 * use is an extra, opening a document must not fail because of it.
 */
export async function keepWasmCached(
  resourceUrls: readonly string[],
  storage: CacheStorageLike
): Promise<string | null> {
  try {
    const url = resourceUrls.find((u) => u.split('?')[0]?.endsWith('.wasm'));
    if (!url) return null;
    const cache = await storage.open(WASM_CACHE_NAME);
    if (!(await cache.match(url))) await cache.add(url);
    // Only earlier versions of this file. The service worker puts every .wasm into
    // this cache, so another module's file must stay
    const mine = stemOf(url);
    for (const old of await cache.keys()) {
      if (old.url !== url && stemOf(old.url) === mine) await cache.delete(old.url);
    }
    return url;
  } catch {
    return null;
  }
}
