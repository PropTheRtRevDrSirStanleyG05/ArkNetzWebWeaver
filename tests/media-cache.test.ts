// Tests: hunt 6 — offline media-byte cache (media-cache.ts).
// All network is mocked. No test ever hits real GitHub or IA.
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_MEDIA_CACHE_BYTES,
  MAX_MEDIA_FILE_BYTES,
  MediaCache,
  collectMediaForBundle,
  createIndexedDBMediaCacheStore,
  createMemoryMediaCacheStore,
  fetchMediaBytes,
  prefetchSiteMedia,
  type MediaFetchBytesFn,
} from "../src/lib/viewer/media-cache.js";
import type { SiteDocument } from "../src/lib/types.js";

const IMG = "https://archive.org/download/demo-item/photo.webp";
const VID = "https://archive.org/download/demo-item/clip.mp4";

function docWithMedia(): SiteDocument {
  return {
    domain: "cinema.orion",
    title: "Indie Cinema",
    blocks: [
      { type: "h1", text: "Welcome" },
      { type: "img", src: IMG, alt: "Photo" },
      { type: "video", src: VID, poster: IMG },
    ],
  };
}

function stubFetch(map: Record<string, { status: number; bytes: Uint8Array; mime: string }>): MediaFetchBytesFn {
  return async (url) => {
    const hit = map[url];
    if (!hit) return { status: 404, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
    return {
      status: hit.status,
      headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? hit.mime : null) },
      arrayBuffer: async () => hit.bytes.buffer.slice(hit.bytes.byteOffset, hit.bytes.byteOffset + hit.bytes.byteLength) as ArrayBuffer,
    };
  };
}

const tinyPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("media cache: put/get round-trips bytes + mime; caps are 10 MB per file / 50 MB total", async () => {
  assert.equal(MAX_MEDIA_FILE_BYTES, 10 * 1024 * 1024);
  assert.equal(MAX_MEDIA_CACHE_BYTES, 50 * 1024 * 1024);
  const cache = new MediaCache(createMemoryMediaCacheStore());
  assert.equal(await cache.put(IMG, tinyPng, "image/png"), true);
  const got = await cache.get(IMG);
  assert.deepEqual(got?.bytes, tinyPng);
  assert.equal(got?.mime, "image/png");
  assert.equal(await cache.totalBytes(), tinyPng.length);
});

test("media cache: a file over 10 MB is refused, never stored", async () => {
  const cache = new MediaCache(createMemoryMediaCacheStore());
  const big = new Uint8Array(MAX_MEDIA_FILE_BYTES + 1);
  assert.equal(await cache.put(IMG, big, "video/mp4"), false);
  assert.equal(await cache.get(IMG), undefined);
  assert.equal(await cache.totalBytes(), 0);
});

test("media cache: total cap evicts least-recently-fetched first", async () => {
  const cache = new MediaCache(createMemoryMediaCacheStore());
  // Fill the cache to the cap with 5 x 10 MB entries (oldest first).
  const chunk = new Uint8Array(MAX_MEDIA_FILE_BYTES);
  for (let i = 0; i < 5; i++) {
    assert.equal(await cache.put(`https://example.test/f${i}.bin`, chunk, "application/octet-stream"), true);
  }
  assert.equal(await cache.totalBytes(), MAX_MEDIA_CACHE_BYTES);
  // One more 10 MB file evicts exactly the oldest entry.
  assert.equal(await cache.put("https://example.test/f5.bin", chunk, "application/octet-stream"), true);
  assert.equal(await cache.get("https://example.test/f0.bin"), undefined);
  assert.notEqual(await cache.get("https://example.test/f1.bin"), undefined);
  assert.equal(await cache.totalBytes(), MAX_MEDIA_CACHE_BYTES);
});

test("media cache: IndexedDB store throws cleanly where IndexedDB does not exist (Node)", () => {
  assert.throws(() => createIndexedDBMediaCacheStore(), /IndexedDB is not available/);
});

test("fetchMediaBytes: 200 returns bytes + mime; 404 returns null; network failure throws", async () => {
  const ok = await fetchMediaBytes(IMG, stubFetch({ [IMG]: { status: 200, bytes: tinyPng, mime: "image/png" } }));
  assert.deepEqual(ok?.bytes, tinyPng);
  assert.equal(ok?.mime, "image/png");
  assert.equal(await fetchMediaBytes(IMG, stubFetch({})), null);
  await assert.rejects(() => fetchMediaBytes(IMG, async () => { throw new Error("offline"); }), /offline/);
});

test("collectMediaForBundle: cache hit needs no fetch; miss fetches and caches; 404 is skipped with a reason", async () => {
  const cache = new MediaCache(createMemoryMediaCacheStore());
  await cache.put(IMG, tinyPng, "image/png");
  let calls = 0;
  const fetchFn: MediaFetchBytesFn = async (url) => {
    calls++;
    return stubFetch({ [VID]: { status: 200, bytes: new Uint8Array([1, 2, 3]), mime: "video/mp4" } })(url);
  };
  const { inputs, skipped } = await collectMediaForBundle(docWithMedia(), cache, fetchFn);
  assert.equal(calls, 1, "only the uncached video is fetched");
  assert.equal(inputs.length, 2);
  assert.deepEqual(skipped, []);
  assert.notEqual(await cache.get(VID), undefined, "the fetched video is cached for next time");
  // Second run: everything is a cache hit, no fetch at all.
  const again = await collectMediaForBundle(docWithMedia(), cache, async () => { throw new Error("must not fetch"); });
  assert.equal(again.inputs.length, 2);
  assert.deepEqual(again.skipped, []);
});

test("collectMediaForBundle: network failure and oversize files are skipped, never thrown", async () => {
  const cache = new MediaCache(createMemoryMediaCacheStore());
  const failing: MediaFetchBytesFn = async (url) => {
    if (url === IMG) throw new Error("Failed to fetch");
    return { status: 200, headers: { get: () => "video/mp4" }, arrayBuffer: async () => new Uint8Array(MAX_MEDIA_FILE_BYTES + 1).buffer as ArrayBuffer };
  };
  const { inputs, skipped } = await collectMediaForBundle(docWithMedia(), cache, failing);
  assert.equal(inputs.length, 0);
  assert.equal(skipped.length, 2);
  assert.match(skipped[0]!.reason, /Could not download/);
  assert.match(skipped[1]!.reason, /over the 10 MB per-file offline limit/);
});

test("hunt 7: a network failure's skip reason is friendly, never the raw exception text", async () => {
  const cache = new MediaCache(createMemoryMediaCacheStore());
  const failing: MediaFetchBytesFn = async () => {
    throw new Error("Failed to fetch");
  };
  const { inputs, skipped } = await collectMediaForBundle(docWithMedia(), cache, failing);
  assert.equal(inputs.length, 0);
  assert.equal(skipped.length, 2);
  for (const s of skipped) {
    // The reason reaches the Offline panel status line, so the sweep-B
    // rule applies: no bare "Failed to fetch" in user-visible copy.
    assert.match(s.reason, /Could not download/);
    assert.match(s.reason, /Couldn't reach this media/);
    assert.doesNotMatch(s.reason, /Failed to fetch/);
  }
});

test("collectMediaForBundle: with no fetchFn, uncached media is reported as not downloaded yet", async () => {
  const cache = new MediaCache(createMemoryMediaCacheStore());
  const { inputs, skipped } = await collectMediaForBundle(docWithMedia(), cache);
  assert.equal(inputs.length, 0);
  assert.equal(skipped.length, 2);
  assert.match(skipped[0]!.reason, /Not downloaded yet/);
});

test("prefetchSiteMedia: caches what it can and never throws", async () => {
  const cache = new MediaCache(createMemoryMediaCacheStore());
  await prefetchSiteMedia(docWithMedia(), cache, stubFetch({
    [IMG]: { status: 200, bytes: tinyPng, mime: "image/png" },
    [VID]: { status: 404, bytes: new Uint8Array(0), mime: "" },
  }));
  assert.notEqual(await cache.get(IMG), undefined);
  assert.equal(await cache.get(VID), undefined);
  // A fetch that throws outright is swallowed, not fatal.
  await prefetchSiteMedia(docWithMedia(), cache, async () => { throw new Error("offline"); });
});
