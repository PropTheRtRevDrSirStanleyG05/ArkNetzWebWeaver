// Tests: ToS acceptance persistence (hunt 6, R1).
// The panel promises acceptance is "recorded on this device", but the
// mount used to build a memory store, so a reload lost it. The
// persistent store writes through to localStorage; these tests prove a
// second store instance (what a reload builds) sees the same
// acceptance, and that missing/corrupt storage degrades to memory
// without throwing. No test ever touches the network.
import test from "node:test";
import assert from "node:assert/strict";
import {
  TOS_STORAGE_KEY,
  createPersistentTosStore,
  hasAccepted,
  recordAcceptance,
} from "../src/lib/network/tos.js";

/** Minimal localStorage stand-in backed by a Map. */
function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
}

function installStorage(storage: Storage | undefined): () => void {
  const g = globalThis as Record<string, unknown>;
  const prev = g.localStorage;
  if (storage === undefined) delete g.localStorage;
  else g.localStorage = storage;
  return () => {
    if (prev === undefined) delete g.localStorage;
    else g.localStorage = prev;
  };
}

test("hunt 6 (R1): persistent ToS store survives a second store instance (simulated reload)", async () => {
  const restore = installStorage(fakeStorage());
  try {
    const first = createPersistentTosStore();
    await recordAcceptance(first, "guest", "first-sign-in", new Date("2026-11-28T12:00:00.000Z"));
    // A fresh instance — what a page reload builds — reads the same acceptance.
    const second = createPersistentTosStore();
    const found = await hasAccepted(second, "guest");
    assert.ok(found);
    assert.equal(found.accountId, "guest");
    assert.equal(found.acceptedAt, "2026-11-28T12:00:00.000Z");
    assert.equal(second.peek("guest")?.action, "first-sign-in");
    assert.equal(await hasAccepted(second, "someone-else"), null);
  } finally {
    restore();
  }
});

test("hunt 6 (R1): persistent ToS store falls back to memory without localStorage", async () => {
  const restore = installStorage(undefined);
  try {
    const store = createPersistentTosStore();
    await recordAcceptance(store, "guest", "publish");
    assert.equal((await hasAccepted(store, "guest"))?.action, "publish");
  } finally {
    restore();
  }
});

test("hunt 6 (R1): corrupt stored JSON is tolerated, and a new acceptance still saves", async () => {
  const storage = fakeStorage();
  storage.setItem(TOS_STORAGE_KEY, "{not json");
  const restore = installStorage(storage);
  try {
    const store = createPersistentTosStore();
    assert.equal(await hasAccepted(store, "guest"), null);
    await recordAcceptance(store, "guest", "domain-claim");
    assert.equal((await hasAccepted(store, "guest"))?.action, "domain-claim");
  } finally {
    restore();
  }
});
