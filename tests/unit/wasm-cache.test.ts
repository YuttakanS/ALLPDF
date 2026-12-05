import { describe, expect, it } from 'vitest';
import { keepWasmCached, type CacheStorageLike } from '../../src/workers/wasm-cache';
import { WASM_CACHE_NAME } from '../../src/shared/cache-names';

/** Phase 1H / H5: the engine's WASM is kept after first use, old versions are removed. */

function fakeStorage(initial: string[] = [], failAdd = false) {
  const opened: string[] = [];
  const urls = new Set(initial);
  const added: string[] = [];
  const storage: CacheStorageLike = {
    open: async (name) => {
      opened.push(name);
      return {
        match: async (url) => (urls.has(url) ? {} : undefined),
        add: async (url) => {
          if (failAdd) throw new TypeError('Failed to fetch');
          added.push(url);
          urls.add(url);
        },
        keys: async () => [...urls].map((url) => ({ url })),
        delete: async (url) => urls.delete(url),
      };
    },
  };
  return { storage, opened, urls, added };
}

const WASM = 'https://app.example/assets/mupdf-wasm-AAAA1111.wasm';

describe('H5: keepWasmCached', () => {
  it('adds the fetched .wasm to the cache the service worker reads', async () => {
    const f = fakeStorage();
    const kept = await keepWasmCached(
      ['https://app.example/assets/mupdf-BBBB.js', WASM],
      f.storage
    );
    expect(kept).toBe(WASM);
    expect(f.opened).toEqual([WASM_CACHE_NAME]);
    expect(f.added).toEqual([WASM]);
  });

  it('does not fetch again when it is cached already, and removes the files of earlier versions', async () => {
    const old = 'https://app.example/assets/mupdf-wasm-OLD00000.wasm';
    const f = fakeStorage([old, WASM]);
    expect(await keepWasmCached([WASM], f.storage)).toBe(WASM);
    expect(f.added).toEqual([]);
    expect([...f.urls]).toEqual([WASM]);
  });

  it('keeps the WASM of another module: only earlier versions of the same file are removed', async () => {
    // Review of H5: the service worker puts every .wasm into this cache. Deleting
    // "everything but mine" would remove a second engine each time this worker starts
    const other = 'https://app.example/assets/hb-subset-ZZZZ9999.wasm';
    const old = 'https://app.example/assets/mupdf-wasm-OLD00000.wasm';
    const f = fakeStorage([other, old]);
    expect(await keepWasmCached([WASM], f.storage)).toBe(WASM);
    expect([...f.urls].sort()).toEqual([other, WASM].sort());
  });

  it('does nothing when no .wasm was fetched', async () => {
    const f = fakeStorage();
    expect(
      await keepWasmCached(['https://app.example/assets/index-CCCC.js'], f.storage)
    ).toBeNull();
    expect(f.opened).toEqual([]);
  });

  it('never throws: no network or no storage only means no offline copy', async () => {
    expect(await keepWasmCached([WASM], fakeStorage([], true).storage)).toBeNull();
    const broken: CacheStorageLike = {
      open: async () => {
        throw new DOMException('denied', 'SecurityError');
      },
    };
    expect(await keepWasmCached([WASM], broken)).toBeNull();
  });
});
