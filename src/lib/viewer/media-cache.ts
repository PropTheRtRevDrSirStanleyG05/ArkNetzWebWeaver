// ArkNetzWebWeaver — media-byte cache for offline bundles (hunt 6).
// Hunt 5 P3: "Save Site Offline" always packed 0 media because no
// media-byte cache existed — the ETag cache (cache.ts) holds text /
// .zst responses only, and packSiteOffline() was always called with
// []. This module is the missing piece: media bytes fetched when a
// site is viewed or saved, stored keyed by URL, packed into the
// .arknetz bundle, and restored (as blob: URLs) when the bundle opens.
//
// Design:
// - One entry per URL: bytes + mime + fetchedAt (LRU clock).
// - Per-file cap 10 MB: a file over the cap is never cached (a 4K
//   video must not evict the whole cache or blow up the bundle) —
//   collectMediaForBundle records it as missing with a plain reason.
// - Total cap 50 MB: putting a new entry evicts least-recently-fetched
//   entries first, oldest first, until the total fits. The caps are
//   exported so tests and the UI can quote them.
// - No network in the store itself: fetching is injected
//   (fetchMediaBytes), so tests run in Node with a stub fetch and the
//   shell wires plain window.fetch. archive.org/download sends
//   `Access-Control-Allow-Origin: *` (verified live 2026-11-29 with
//   curl: present on download responses), so no Rust command is
//   needed for the fetch — unlike github.com/login and web.archive.org
//   CDX, which send none.
// - IndexedDB store mirrors the streaming-store shape (one DB,
//   object store keyed by url, open-per-transaction); IndexedDB stores
//   Uint8Array natively via structured clone, no base64 round-trip.
//   The memory store is the fallback (and the test double).

import { collectMediaRefs, type OfflineMediaInput } from "./offline.js";
import { friendlyErrorMessage } from "../friendly-error.js";
import type { SiteDocument } from "../types.js";

/** A single media file is never cached when it is over this size. */
export const MAX_MEDIA_FILE_BYTES = 10 * 1024 * 1024;
/** The whole media cache never holds more than this. */
export const MAX_MEDIA_CACHE_BYTES = 50 * 1024 * 1024;

export interface MediaCacheEntry {
  url: string;
  bytes: Uint8Array;
  mime: string;
  fetchedAt: number;
}

export interface MediaCacheStore {
  get(url: string): Promise<MediaCacheEntry | undefined>;
  put(entry: MediaCacheEntry): Promise<void>;
  delete(url: string): Promise<void>;
  /** All entries (metadata + bytes), for eviction accounting. */
  list(): Promise<MediaCacheEntry[]>;
}

export function createMemoryMediaCacheStore(): MediaCacheStore {
  const map = new Map<string, MediaCacheEntry>();
  return {
    async get(url) {
      return map.get(url);
    },
    async put(entry) {
      map.set(entry.url, entry);
    },
    async delete(url) {
      map.delete(url);
    },
    async list() {
      return [...map.values()];
    },
  };
}

const IDB_DB = "arknetz-media-cache";
const IDB_STORE = "media";

export function createIndexedDBMediaCacheStore(): MediaCacheStore {
  if (typeof indexedDB === "undefined") {
    throw new Error("IndexedDB is not available in this environment");
  }
  const open = (): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_DB, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(IDB_STORE, { keyPath: "url" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  const run = async <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const r = fn(db.transaction(IDB_STORE, mode).objectStore(IDB_STORE));
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    } finally {
      db.close();
    }
  };
  return {
    get: (url) => run("readonly", (s) => s.get(url)),
    put: async (entry) => {
      await run("readwrite", (s) => s.put(entry));
    },
    delete: async (url) => {
      await run("readwrite", (s) => s.delete(url));
    },
    list: () => run("readonly", (s) => s.getAll()),
  };
}

/** Byte cache with caps + LRU eviction, over an injected store. */
export class MediaCache {
  constructor(private readonly store: MediaCacheStore) {}

  async get(url: string): Promise<MediaCacheEntry | undefined> {
    return this.store.get(url);
  }

  async has(url: string): Promise<boolean> {
    return (await this.store.get(url)) !== undefined;
  }

  /** Store bytes under `url`. Returns false (and stores nothing) when
   *  the file is over MAX_MEDIA_FILE_BYTES. Otherwise evicts the
   *  least-recently-fetched entries until the total fits under
   *  MAX_MEDIA_CACHE_BYTES, then stores. An entry for a URL that is
   *  already cached is replaced, not duplicated. */
  async put(url: string, bytes: Uint8Array, mime: string): Promise<boolean> {
    if (bytes.length > MAX_MEDIA_FILE_BYTES) return false;
    const entries = await this.store.list();
    let total = entries.reduce((n, e) => n + (e.url === url ? 0 : e.bytes.length), 0);
    const oldestFirst = entries
      .filter((e) => e.url !== url)
      .sort((a, b) => a.fetchedAt - b.fetchedAt);
    for (const victim of oldestFirst) {
      if (total + bytes.length <= MAX_MEDIA_CACHE_BYTES) break;
      await this.store.delete(victim.url);
      total -= victim.bytes.length;
    }
    if (total + bytes.length > MAX_MEDIA_CACHE_BYTES) return false;
    await this.store.put({ url, bytes, mime, fetchedAt: Date.now() });
    return true;
  }

  async totalBytes(): Promise<number> {
    const entries = await this.store.list();
    return entries.reduce((n, e) => n + e.bytes.length, 0);
  }

  async list(): Promise<MediaCacheEntry[]> {
    return this.store.list();
  }

  async delete(url: string): Promise<void> {
    await this.store.delete(url);
  }
}

export type MediaFetchBytesFn = (url: string) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/** Fetch one media file's bytes. Returns null on any non-200 status
 *  (404 = not there, not a crash); throws on a network failure so the
 *  caller can tell "offline" apart from "missing". */
export async function fetchMediaBytes(
  url: string,
  fetchFn: MediaFetchBytesFn,
): Promise<{ bytes: Uint8Array; mime: string } | null> {
  const res = await fetchFn(url);
  if (res.status !== 200) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  const mime = res.headers.get("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
  return { bytes, mime };
}

export interface CollectedMedia {
  /** Pack-ready inputs (cache hits + freshly fetched). */
  inputs: OfflineMediaInput[];
  /** Hotlinks that could NOT be packed, with the plain-English reason
   *  packSiteOffline records in the manifest. */
  skipped: Array<{ hotlink: string; reason: string }>;
}

/** Gather pack inputs for a document: cache hits first, then fetch
 *  what is missing (and cache it for next time, within the caps).
 *  A fetch failure never throws — the hotlink is reported as skipped
 *  with the reason, so "Save Site Offline" still packs the site.
 *  With no fetchFn (cache-only callers) every uncached hotlink is
 *  reported as not downloaded yet. */
export async function collectMediaForBundle(
  doc: SiteDocument,
  cache: MediaCache,
  fetchFn?: MediaFetchBytesFn,
): Promise<CollectedMedia> {
  const inputs: OfflineMediaInput[] = [];
  const skipped: Array<{ hotlink: string; reason: string }> = [];
  for (const hotlink of collectMediaRefs(doc)) {
    const cached = await cache.get(hotlink);
    if (cached) {
      inputs.push({ hotlink, bytes: cached.bytes, mime: cached.mime });
      continue;
    }
    if (!fetchFn) {
      skipped.push({ hotlink, reason: "Not downloaded yet — open the site online once so the media is cached, then save it offline again." });
      continue;
    }
    let fetched: { bytes: Uint8Array; mime: string } | null;
    try {
      fetched = await fetchMediaBytes(hotlink, fetchFn);
    } catch (err) {
      // Hunt 7: the raw thrown message must never reach the status
      // line (sweep-B rule) — a bare "Failed to fetch" used to land
      // here verbatim inside the parentheses. The friendly form names
      // the same failure in plain words.
      skipped.push({
        hotlink,
        reason: `Could not download this media (${friendlyErrorMessage(err, "this media")}) — open the site online and save it again.`,
      });
      continue;
    }
    if (!fetched) {
      skipped.push({ hotlink, reason: "Not downloaded yet — open the site online once so the media is cached, then save it offline again." });
      continue;
    }
    if (fetched.bytes.length > MAX_MEDIA_FILE_BYTES) {
      skipped.push({
        hotlink,
        reason: `This media is ${(fetched.bytes.length / (1024 * 1024)).toFixed(1)} MB — over the ${(MAX_MEDIA_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB per-file offline limit, so it was left out of the bundle.`,
      });
      continue;
    }
    await cache.put(hotlink, fetched.bytes, fetched.mime);
    inputs.push({ hotlink, bytes: fetched.bytes, mime: fetched.mime });
  }
  return { inputs, skipped };
}

/** Best-effort background prefetch: when a site is viewed, fetch its
 *  media into the cache so a later "Save Site Offline" finds it
 *  already there. Never throws and never blocks the render — every
 *  failure is swallowed, because viewing must not fail over media. */
export async function prefetchSiteMedia(
  doc: SiteDocument,
  cache: MediaCache,
  fetchFn: MediaFetchBytesFn,
): Promise<void> {
  for (const hotlink of collectMediaRefs(doc)) {
    try {
      if (await cache.has(hotlink)) continue;
      const fetched = await fetchMediaBytes(hotlink, fetchFn);
      if (!fetched || fetched.bytes.length > MAX_MEDIA_FILE_BYTES) continue;
      await cache.put(hotlink, fetched.bytes, fetched.mime);
    } catch {
      // Viewing must not fail over media. Next save retries the fetch.
    }
  }
}
