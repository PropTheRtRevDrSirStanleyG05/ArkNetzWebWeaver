// Tests: multi-root peering (hunt 9) — root-list storage, migration,
// list operations, and the Settings UI view model / render.
// The 3 single-root baseline tests in tests/registry.test.ts are NOT
// touched here; they pin the old behaviour and must still pass.
import test from "node:test";
import assert from "node:assert/strict";
import {
  addRoot,
  createMemoryRootListStore,
  defaultRootList,
  defaultRootRegistry,
  isValidRootId,
  isValidRootRepo,
  loadRootList,
  manifestUrlForRepo,
  migrateRootList,
  moveRoot,
  parseRootList,
  parseRootRegistry,
  primaryRoot,
  removeRoot,
  rootIdForRepo,
  setPrimary,
} from "../src/lib/roots.js";
import type { RootRegistryList } from "../src/lib/roots.js";
import {
  renderRootRegistriesHtml,
  rootRegistriesListView,
} from "../src/lib/network/roots-ui.js";
import { DEFAULT_ROOT_REPO } from "../src/lib/config.js";

const ALT_REPO = "community/alt-root";
const THIRD_REPO = "example/third-root";

function twoRootList(): RootRegistryList {
  const { list } = addRoot(defaultRootList(), ALT_REPO, "Community alt root");
  return list;
}

function threeRootList(): RootRegistryList {
  const { list } = addRoot(twoRootList(), THIRD_REPO, "Third root");
  return list;
}

// --- defaults -----------------------------------------------------------

test("defaultRootList is one entry: the real DEFAULT_ROOT_REPO as primary", () => {
  const list = defaultRootList();
  assert.equal(list.version, "1");
  assert.equal(list.roots.length, 1);
  const root = list.roots[0] as NonNullable<typeof list.roots[0]>;
  assert.equal(root.repo, DEFAULT_ROOT_REPO);
  assert.equal(root.repo, "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root");
  assert.equal(root.primary, true);
  assert.equal(root.id, "stanbeyond-main");
  assert.equal(root.manifestUrl, manifestUrlForRepo(DEFAULT_ROOT_REPO));
  assert.equal(root.masterGithubUser, "PropTheRtRevDrSirStanleyG05");
  assert.equal(primaryRoot(list).id, "stanbeyond-main");
});

test("defaultRootRegistry manifest URL is a raw.githubusercontent.com read URL", () => {
  assert.match(defaultRootRegistry().manifestUrl, /^https:\/\/raw\.githubusercontent\.com\//);
});

// --- validation ---------------------------------------------------------

test("isValidRootId / isValidRootRepo accept the documented shapes and reject the rest", () => {
  assert.equal(isValidRootId("stanbeyond-main"), true);
  assert.equal(isValidRootId("community-alt-root"), true);
  assert.equal(isValidRootId("a"), true);
  assert.equal(isValidRootId("Main"), false);
  assert.equal(isValidRootId("-x"), false);
  assert.equal(isValidRootId("x--y"), false);
  assert.equal(isValidRootId(""), false);
  assert.equal(isValidRootRepo("community/alt-root"), true);
  assert.equal(isValidRootRepo("PropTheRtRevDrSirStanleyG05/arknetz-protocol-root"), true);
  assert.equal(isValidRootRepo("a/b/c"), false);
  assert.equal(isValidRootRepo("noslash"), false);
  assert.equal(isValidRootRepo("/repo"), false);
  assert.equal(isValidRootRepo("owner/"), false);
});

test("rootIdForRepo derives the client-local slug from a repo", () => {
  assert.equal(rootIdForRepo("community/alt-root"), "community-alt-root");
  assert.equal(rootIdForRepo("PropTheRtRevDrSirStanleyG05/arknetz-protocol-root"), "propthertrevdrsirstanleyg05-arknetz-protocol-root");
});

test("parseRootList rejects two primaries, zero primaries, dup ids/repos, bad urls", () => {
  const good = defaultRootList();
  const twoPrimaries: RootRegistryList = {
    version: "1",
    roots: [defaultRootRegistry(), { ...defaultRootRegistry(), id: "other", repo: ALT_REPO, primary: true }],
  };
  assert.throws(() => parseRootList(twoPrimaries), /exactly one primary/);
  const noPrimary: RootRegistryList = {
    version: "1",
    roots: [{ ...defaultRootRegistry(), primary: false }],
  };
  assert.throws(() => parseRootList(noPrimary), /exactly one primary/);
  const dupRepo: RootRegistryList = {
    version: "1",
    roots: [defaultRootRegistry(), { ...defaultRootRegistry(), id: "other", primary: false }],
  };
  assert.throws(() => parseRootList(dupRepo), /duplicate repo/);
  assert.throws(() => parseRootRegistry({ ...defaultRootRegistry(), manifestUrl: "https://example.com/manifest.json" }), /raw\.githubusercontent/);
  assert.throws(() => parseRootRegistry({ ...defaultRootRegistry(), id: "Bad Id" }), /invalid id/);
  assert.throws(() => parseRootList({ version: "2", roots: [defaultRootRegistry()] }), /unsupported version/);
  assert.throws(() => parseRootList({ version: "1", roots: [] }), /no roots/);
  assert.equal(parseRootList(good).roots.length, 1);
});

test("parseRootList normalises a hand-edited list to primary-first", () => {
  // The resolver treats roots[0] as primary; a stored list whose flagged
  // primary sits elsewhere must come back primary-first, peer order kept,
  // so roots[0] and primaryRoot() can never disagree.
  const peer = { ...defaultRootRegistry(), id: "peer", repo: ALT_REPO, primary: false };
  const peer2 = { ...defaultRootRegistry(), id: "peer2", repo: "community/alt-root-2", primary: false };
  const handEdited: RootRegistryList = {
    version: "1",
    roots: [peer, defaultRootRegistry(), peer2],
  };
  const parsed = parseRootList(handEdited);
  assert.equal(parsed.roots[0]?.id, "stanbeyond-main");
  assert.equal(parsed.roots[0]?.primary, true);
  assert.deepEqual(parsed.roots.map((r) => r.id), ["stanbeyond-main", "peer", "peer2"]);
  assert.equal(primaryRoot(parsed).id, parsed.roots[0]?.id);
});

// --- migration ----------------------------------------------------------

test("migrateRootList: nothing stored -> default list, migrated", () => {
  for (const stored of [null, undefined]) {
    const { list, migrated, note } = migrateRootList(stored);
    assert.equal(list.roots.length, 1);
    assert.equal(list.roots[0]?.repo, DEFAULT_ROOT_REPO);
    assert.equal(migrated, true);
    assert.match(note, /default single root/);
  }
});

test("migrateRootList: legacy single-root string -> one-entry list with that repo as primary", () => {
  const { list, migrated, note } = migrateRootList(ALT_REPO);
  assert.equal(migrated, true);
  assert.equal(list.roots.length, 1);
  assert.equal(list.roots[0]?.repo, ALT_REPO);
  assert.equal(list.roots[0]?.primary, true);
  assert.equal(list.roots[0]?.id, "community-alt-root");
  assert.equal(list.roots[0]?.manifestUrl, manifestUrlForRepo(ALT_REPO));
  assert.equal(list.roots[0]?.masterGithubUser, "community");
  assert.match(note, /Migrated the single stored root/);
});

test("migrateRootList: legacy { rootRepo } object -> one-entry list", () => {
  const { list, migrated } = migrateRootList({ rootRepo: ALT_REPO });
  assert.equal(migrated, true);
  assert.equal(list.roots[0]?.repo, ALT_REPO);
  assert.equal(list.roots[0]?.primary, true);
});

test("migrateRootList: a v1 list passes through unchanged, not migrated", () => {
  const stored = twoRootList();
  const { list, migrated } = migrateRootList(stored);
  assert.equal(migrated, false);
  assert.deepEqual(list, stored);
});

test("migrateRootList: garbage -> default list, never throws at launch", () => {
  for (const stored of ["not a repo", 42, { version: "1", roots: [{ id: "x" }] }, { rootRepo: "bad" }]) {
    const { list, migrated } = migrateRootList(stored);
    assert.equal(list.roots.length, 1);
    assert.equal(list.roots[0]?.repo, DEFAULT_ROOT_REPO);
    assert.equal(migrated, true);
  }
});

test("loadRootList round-trips through the memory store", async () => {
  const store = createMemoryRootListStore();
  const first = await loadRootList(store);
  assert.equal(first.list.roots.length, 1);
  assert.equal(first.migrated, true);
  await store.save(twoRootList());
  const second = await loadRootList(store);
  assert.equal(second.migrated, false);
  assert.equal(second.list.roots.length, 2);
  assert.equal((store.peek() as RootRegistryList | null)?.roots.length, 2);
});

// --- list operations ----------------------------------------------------

test("addRoot adds a peer as non-primary; rejects duplicates and bad repos", () => {
  const { list, root } = addRoot(defaultRootList(), ALT_REPO, "Community alt root");
  assert.equal(list.roots.length, 2);
  assert.equal(root.primary, false);
  assert.equal(root.id, "community-alt-root");
  assert.equal(root.label, "Community alt root");
  assert.equal(list.roots[0]?.primary, true);
  assert.throws(() => addRoot(list, ALT_REPO), /already in the .* list/);
  assert.throws(() => addRoot(list, "Community/Alt-Root"), /already in the .* list/);
  assert.throws(() => addRoot(list, "not-a-repo"), /not a valid owner\/repo/);
  // The input list is not mutated.
  assert.equal(defaultRootList().roots.length, 1);
});

test("removeRoot refuses the last root", () => {
  assert.throws(() => removeRoot(defaultRootList(), "stanbeyond-main"), /last root/);
  assert.throws(() => removeRoot(defaultRootList(), "nope"), /no root with id/);
});

test("removeRoot removing the primary promotes the next root and says so", () => {
  const { list, note } = removeRoot(twoRootList(), "stanbeyond-main");
  assert.equal(list.roots.length, 1);
  assert.equal(list.roots[0]?.repo, ALT_REPO);
  assert.equal(list.roots[0]?.primary, true);
  assert.match(note, /now the primary root/);
  assert.match(note, /community\/alt-root/);
});

test("removeRoot removing a peer leaves the primary alone", () => {
  const { list, note } = removeRoot(twoRootList(), "community-alt-root");
  assert.equal(list.roots.length, 1);
  assert.equal(list.roots[0]?.primary, true);
  assert.match(note, /Removed root "community\/alt-root"/);
});

test("setPrimary moves the new primary to the front and leaves exactly one primary", () => {
  const next = setPrimary(threeRootList(), "example-third-root");
  assert.equal(next.roots[0]?.id, "example-third-root");
  assert.equal(next.roots[0]?.primary, true);
  assert.equal(next.roots.filter((r) => r.primary).length, 1);
  assert.equal(next.roots[1]?.repo, DEFAULT_ROOT_REPO);
  assert.throws(() => setPrimary(next, "nope"), /no root with id/);
});

test("moveRoot reorders; moving the first entry's neighbour up makes it primary", () => {
  const list = threeRootList();
  const moved = moveRoot(list, "community-alt-root", "up");
  assert.equal(moved.roots[0]?.id, "community-alt-root");
  assert.equal(moved.roots[0]?.primary, true);
  assert.equal(moved.roots.filter((r) => r.primary).length, 1);
  const down = moveRoot(list, "stanbeyond-main", "down");
  assert.equal(down.roots[0]?.id, "community-alt-root");
  assert.equal(down.roots[0]?.primary, true);
  // Edge moves are no-ops.
  assert.deepEqual(moveRoot(list, "stanbeyond-main", "up"), list);
  assert.deepEqual(moveRoot(list, "example-third-root", "down"), list);
  assert.throws(() => moveRoot(list, "nope", "up"), /no root with id/);
});

// --- Settings UI view model + render ------------------------------------

test("rootRegistriesListView: rows carry primary/remove/move state; last root cannot be removed", () => {
  const single = rootRegistriesListView(defaultRootList());
  assert.equal(single.rows.length, 1);
  assert.equal(single.rows[0]?.isPrimary, true);
  assert.equal(single.rows[0]?.canRemove, false);
  assert.equal(single.rows[0]?.canMoveUp, false);
  assert.equal(single.rows[0]?.canMoveDown, false);
  const two = rootRegistriesListView(twoRootList());
  assert.equal(two.rows[0]?.canRemove, true);
  assert.equal(two.rows[0]?.canMoveDown, true);
  assert.equal(two.rows[1]?.canMoveUp, true);
  assert.equal(two.rows[1]?.isPrimary, false);
  assert.equal(two.primaryRepo, DEFAULT_ROOT_REPO);
});

test("renderRootRegistriesHtml: primary badge, peer actions, add form, no remove button for the last root", () => {
  const singleHtml = renderRootRegistriesHtml(rootRegistriesListView(defaultRootList()));
  assert.match(singleHtml, /Primary registry/);
  assert.match(singleHtml, /an-root-repo-input/);
  assert.match(singleHtml, /an-root-add-btn/);
  assert.doesNotMatch(singleHtml, /data-root-action="remove"/);
  const twoHtml = renderRootRegistriesHtml(rootRegistriesListView(twoRootList()));
  assert.match(twoHtml, /Secondary community registry/);
  assert.match(twoHtml, /data-root-action="remove"/);
  assert.match(twoHtml, /data-root-action="primary"/);
  assert.match(twoHtml, /data-root-action="up"/);
  assert.match(twoHtml, /data-root-action="down"/);
  assert.match(twoHtml, /community\/alt-root/);
  const withStatus = renderRootRegistriesHtml(
    rootRegistriesListView(twoRootList(), "Added root."),
  );
  assert.match(withStatus, /Added root\./);
});

// --- Step 2: RegistryResolver multi-root -------------------------------

import {
  CachedFetcher,
  createMemoryCacheStore,
} from "../src/lib/cache.js";
import {
  CorruptShardError,
  RegistryResolver,
  compareProtocolVersions,
  defaultManifest,
  parseManifest,
  registryShardUrlForRoot,
  registryShardZstUrlForRoot,
  shardForDomain,
} from "../src/lib/registry.js";
import { compressJson } from "../src/lib/zstd.js";
import {
  DEFAULT_ROOT_ID,
  type RootRegistry,
} from "../src/lib/roots.js";

/** Strict text fetch: unmapped URLs 404 (unlike the registry.test.ts
 *  mock, which answers "{}" for anything unmapped). */
function strictMockFetch(map: Record<string, { status: number; body: string }>) {
  return async (url: string) => {
    const r = map[url];
    if (!r) {
      return { status: 404, headers: { get: () => null }, text: async () => "not found" };
    }
    return {
      status: r.status,
      headers: { get: (_n: string) => null },
      text: async () => r.body,
    };
  };
}

function mockFetchBytes2(map: Record<string, Uint8Array>) {
  return async (url: string) => {
    const bytes = map[url];
    if (!bytes) {
      return { status: 404, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
    }
    return {
      status: 200,
      headers: { get: () => null },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    };
  };
}

/** A manifest object for a root (rootId included, protocol 0.1.0). */
function manifestFor(root: RootRegistry, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocolVersion: "0.1.0",
    defaultRootRepo: root.repo,
    masterGithubUser: root.masterGithubUser,
    registryShards: Array.from({ length: 16 }, (_, i) => `arknetz-registry-0${i.toString(16)}`),
    contactsShards: Array.from({ length: 16 }, (_, i) => `arknetz-contacts-0${i.toString(16)}`),
    rootId: root.id,
    ...overrides,
  };
}

async function entryFor(domain: string, backend: string, owner: string): Promise<Record<string, unknown>> {
  return { domain, backend, shard: await shardForDomain(domain), owner };
}

interface RootSpec {
  root: RootRegistry;
  /** Manifest JSON; null = the manifest URL 404s (peer unreachable). */
  manifest?: Record<string, unknown> | null;
  /** Shard contents served as .zst (domain -> entry). */
  shard?: Record<string, unknown>;
  /** Serve invalid bytes for the .zst URL (corrupt shard). */
  corruptZst?: boolean;
  /** Shard contents served as plain .json (zst 404s). */
  plainShard?: Record<string, unknown>;
}

async function buildResolver(specs: RootSpec[], domain: string): Promise<{ resolver: RegistryResolver; seen: string[] }> {
  const fetchMap: Record<string, { status: number; body: string }> = {};
  const bytesMap: Record<string, Uint8Array> = {};
  const seen: string[] = [];
  const record = <T extends (...args: never[]) => unknown>(fn: T): T =>
    ((...args: never[]) => {
      seen.push(String(args[0]));
      return fn(...args);
    }) as T;
  for (const spec of specs) {
    const manifestObj = spec.manifest === undefined ? manifestFor(spec.root) : spec.manifest;
    if (manifestObj === null) continue;
    fetchMap[spec.root.manifestUrl] = { status: 200, body: JSON.stringify(manifestObj) };
    const manifest = parseManifest(manifestObj);
    const zstUrl = await registryShardZstUrlForRoot(manifest, domain);
    const plainUrl = await registryShardUrlForRoot(manifest, domain);
    if (spec.corruptZst) {
      bytesMap[zstUrl] = new TextEncoder().encode("not a zstd frame");
    } else if (spec.shard !== undefined) {
      bytesMap[zstUrl] = await compressJson(spec.shard);
    }
    if (spec.plainShard !== undefined) {
      fetchMap[plainUrl] = { status: 200, body: JSON.stringify(spec.plainShard) };
    }
  }
  const fetcher = new CachedFetcher(
    createMemoryCacheStore(),
    record(strictMockFetch(fetchMap)),
    record(mockFetchBytes2(bytesMap)),
  );
  const resolver = new RegistryResolver(fetcher, {
    roots: specs.map((s) => s.root),
  });
  return { resolver, seen };
}

const PRIMARY = defaultRootRegistry();
const PEER: RootRegistry = {
  id: "community-alt-root",
  repo: "community/alt-root",
  manifestUrl: "https://raw.githubusercontent.com/community/alt-root/main/manifest.json",
  masterGithubUser: "community",
  label: "Community alt root",
  primary: false,
};
const PEER2: RootRegistry = {
  id: "example-third-root",
  repo: "example/third-root",
  manifestUrl: "https://raw.githubusercontent.com/example/third-root/main/manifest.json",
  masterGithubUser: "example",
  label: "Third root",
  primary: false,
};

test("parseManifest keeps rootId; defaultManifest carries the default root id; old manifests omit it", () => {
  assert.equal(defaultManifest().rootId, DEFAULT_ROOT_ID);
  const withId = parseManifest({ ...defaultManifest(), rootId: "community-alt-root" });
  assert.equal(withId.rootId, "community-alt-root");
  const { rootId: _dropped, ...old } = defaultManifest();
  assert.equal(parseManifest(old).rootId, undefined);
  assert.throws(() => parseManifest({ ...defaultManifest(), rootId: 42 }), /rootId/);
});

test("compareProtocolVersions orders dotted versions numerically", () => {
  assert.equal(compareProtocolVersions("0.1.0", "0.1.0"), 0);
  assert.equal(compareProtocolVersions("0.1", "0.1.0"), 0);
  assert.ok(compareProtocolVersions("0.2.0", "0.1.0") > 0);
  assert.ok(compareProtocolVersions("0.1.0", "0.2.0") < 0);
  assert.ok(compareProtocolVersions("0.10.0", "0.9.0") > 0);
});

test("single-root resolver: resolve fetches the shard only — no manifest fetch, no peer", async () => {
  const domain = "computers.edu";
  const entry = await entryFor(domain, "gh:alice/arknetz-site-computers-edu", "alice");
  const { resolver, seen } = await buildResolver(
    [{ root: PRIMARY, shard: { [domain]: entry } }],
    domain,
  );
  assert.equal((await resolver.resolve(domain)).owner, "alice");
  assert.ok(seen.length > 0);
  assert.ok(!seen.some((u) => u.endsWith("/manifest.json")), `manifest was fetched: ${seen.join(", ")}`);
  assert.ok(seen.every((u) => u.includes("arknetz-registry-")), `fetched outside the primary shard repos: ${seen.join(", ")}`);
});

test("primary hit: peers are never consulted", async () => {
  const domain = "computers.edu";
  const entry = await entryFor(domain, "gh:alice/arknetz-site-computers-edu", "alice");
  const peerEntry = await entryFor(domain, "gh:mallory/arknetz-site-computers-edu", "mallory");
  const { resolver, seen } = await buildResolver(
    [
      { root: PRIMARY, shard: { [domain]: entry } },
      { root: PEER, shard: { [domain]: peerEntry } },
    ],
    domain,
  );
  assert.equal((await resolver.resolve(domain)).owner, "alice");
  assert.ok(!seen.some((u) => u.includes("community/")), `peer was consulted: ${seen.join(", ")}`);
});

test("primary miss: the first peer that resolves wins, attempts recorded in order", async () => {
  const domain = "peer-only.edu";
  const peerEntry = await entryFor(domain, "gh:bob/arknetz-site-peer-only-edu", "bob");
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, shard: { [domain]: peerEntry } },
    ],
    domain,
  );
  const res = await resolver.resolveDetailed(domain);
  assert.equal(res.entry.owner, "bob");
  assert.equal(res.viaRootId, "community-alt-root");
  assert.equal(res.viaRepo, "community/alt-root");
  assert.equal(res.viaKind, "root");
  assert.deepEqual(
    res.attempts.map((a) => `${a.rootId}/${a.kind}=${a.outcome}`),
    [
      "stanbeyond-main/manifest=hit",
      "stanbeyond-main/shard=miss",
      "community-alt-root/manifest=hit",
      "community-alt-root/shard=hit",
    ],
  );
  assert.deepEqual(res.conflicts, []);
});

test("unreachable peer manifest is skipped; the next peer is tried", async () => {
  const domain = "third-only.edu";
  const entry = await entryFor(domain, "gh:carol/arknetz-site-third-only-edu", "carol");
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, manifest: null },
      { root: PEER2, shard: { [domain]: entry } },
    ],
    domain,
  );
  const res = await resolver.resolveDetailed(domain);
  assert.equal(res.entry.owner, "carol");
  assert.equal(res.viaRootId, "example-third-root");
  assert.ok(
    res.attempts.some((a) => a.rootId === "community-alt-root" && a.outcome === "skipped-unreachable"),
    JSON.stringify(res.attempts),
  );
});

test("attempt details never carry raw exception text (hunt 10 S1)", async () => {
  // The reader renders attempt detail verbatim in "Resolution details",
  // so every recorded detail must already be plain copy. The unreachable
  // peer's manifest 404s into a JSON SyntaxError internally — that raw
  // shape must not survive into the attempt list.
  const domain = "third-only.edu";
  const entry = await entryFor(domain, "gh:carol/arknetz-site-third-only-edu", "carol");
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, manifest: null },
      { root: PEER2, shard: { [domain]: entry } },
    ],
    domain,
  );
  const res = await resolver.resolveDetailed(domain);
  const skipped = res.attempts.find(
    (a) => a.rootId === "community-alt-root" && a.outcome === "skipped-unreachable",
  );
  assert.ok(skipped, JSON.stringify(res.attempts));
  assert.ok(skipped.detail, "skipped attempt carries a plain-words detail");
  assert.doesNotMatch(skipped.detail, /SyntaxError|Unexpected token|Failed to fetch|TypeError/);
  // Plain copy either way: the fetcher's composed "fetch … failed with
  // HTTP 404" for a 404, or the friendly network sentence for a real
  // connection failure — never a raw exception shape.
  assert.match(skipped.detail, /Couldn't reach|Something went wrong|failed with HTTP/);
  for (const a of res.attempts) {
    if (a.detail) {
      assert.doesNotMatch(a.detail, /SyntaxError|Unexpected token|Failed to fetch|TypeError/, a.detail);
    }
  }
});

test("peer manifest without rootId is rejected", async () => {
  const domain = "noid-only.edu";
  const entry = await entryFor(domain, "gh:carol/arknetz-site-noid-only-edu", "carol");
  const noIdManifest = manifestFor(PEER);
  delete noIdManifest.rootId;
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, manifest: noIdManifest },
      { root: PEER2, shard: { [domain]: entry } },
    ],
    domain,
  );
  const res = await resolver.resolveDetailed(domain);
  assert.equal(res.entry.owner, "carol");
  assert.ok(
    res.attempts.some((a) => a.rootId === "community-alt-root" && a.outcome === "skipped-no-root-id"),
    JSON.stringify(res.attempts),
  );
});

test("peer manifest with a mismatched rootId is rejected", async () => {
  const domain = "mismatch-only.edu";
  const entry = await entryFor(domain, "gh:carol/arknetz-site-mismatch-only-edu", "carol");
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, manifest: manifestFor(PEER, { rootId: "someone-else" }) },
      { root: PEER2, shard: { [domain]: entry } },
    ],
    domain,
  );
  const res = await resolver.resolveDetailed(domain);
  assert.equal(res.entry.owner, "carol");
  assert.ok(
    res.attempts.some((a) => a.rootId === "community-alt-root" && a.outcome === "skipped-root-id-mismatch"),
    JSON.stringify(res.attempts),
  );
});

test("peer manifest with a newer protocolVersion is skipped", async () => {
  const domain = "newproto-only.edu";
  const entry = await entryFor(domain, "gh:carol/arknetz-site-newproto-only-edu", "carol");
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, manifest: manifestFor(PEER, { protocolVersion: "0.2.0" }) },
      { root: PEER2, shard: { [domain]: entry } },
    ],
    domain,
  );
  const res = await resolver.resolveDetailed(domain);
  assert.equal(res.entry.owner, "carol");
  assert.ok(
    res.attempts.some((a) => a.rootId === "community-alt-root" && a.outcome === "skipped-newer-protocol"),
    JSON.stringify(res.attempts),
  );
  // An older peer version resolves normally.
  const { resolver: old } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, manifest: manifestFor(PEER, { protocolVersion: "0.0.9" }), shard: { [domain]: entry } },
    ],
    domain,
  );
  assert.equal((await old.resolve(domain)).owner, "carol");
});

test("corrupt primary shard throws and the peer is never consulted", async () => {
  const domain = "computers.edu";
  const peerEntry = await entryFor(domain, "gh:bob/arknetz-site-computers-edu", "bob");
  const { resolver, seen } = await buildResolver(
    [
      { root: PRIMARY, corruptZst: true },
      { root: PEER, shard: { [domain]: peerEntry } },
    ],
    domain,
  );
  await assert.rejects(() => resolver.resolve(domain), (err: unknown) => {
    assert.ok(err instanceof CorruptShardError);
    assert.match((err as Error).message, /corrupt shard/);
    return true;
  });
  assert.ok(!seen.some((u) => u.includes("community/")), `peer was consulted after a corrupt primary: ${seen.join(", ")}`);
});

test("primary entry whose shard disagrees with SHA256 throws and the peer is never consulted", async () => {
  const domain = "computers.edu";
  const wrongShard = (await shardForDomain(domain)) === "a" ? "b" : "a";
  const bad = { domain, backend: "gh:alice/arknetz-site-computers-edu", shard: wrongShard, owner: "alice" };
  const peerEntry = await entryFor(domain, "gh:bob/arknetz-site-computers-edu", "bob");
  const { resolver, seen } = await buildResolver(
    [
      { root: PRIMARY, shard: { [domain]: bad } },
      { root: PEER, shard: { [domain]: peerEntry } },
    ],
    domain,
  );
  await assert.rejects(() => resolver.resolve(domain), /wrong shard/);
  assert.ok(!seen.some((u) => u.includes("community/")), `peer was consulted after a shard mismatch: ${seen.join(", ")}`);
});

test("corrupt peer shard throws instead of falling through to the next peer", async () => {
  const domain = "peer-corrupt.edu";
  const entry = await entryFor(domain, "gh:carol/arknetz-site-peer-corrupt-edu", "carol");
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, corruptZst: true },
      { root: PEER2, shard: { [domain]: entry } },
    ],
    domain,
  );
  await assert.rejects(() => resolver.resolve(domain), CorruptShardError);
});

test("resolve() fast path stops at the first peer hit — later peers are not consulted", async () => {
  const domain = "first-peer.edu";
  const first = await entryFor(domain, "gh:bob/arknetz-site-first-peer-edu", "bob");
  const second = await entryFor(domain, "gh:carol/arknetz-site-first-peer-edu", "carol");
  const { resolver, seen } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, shard: { [domain]: first } },
      { root: PEER2, shard: { [domain]: second } },
    ],
    domain,
  );
  assert.equal((await resolver.resolve(domain)).owner, "bob");
  assert.ok(!seen.some((u) => u.includes("example/")), `later peer was consulted: ${seen.join(", ")}`);
});

test("no root resolves: resolve throws 'domain not registered' with the attempt list", async () => {
  const domain = "missing.edu";
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, shard: {} },
    ],
    domain,
  );
  await assert.rejects(() => resolver.resolve(domain), /domain not registered: missing\.edu/);
});

test("setRoots swaps the list live", async () => {
  const domain = "peer-site.edu";
  const peerEntry = await entryFor(domain, "gh:bob/arknetz-site-peer-site-edu", "bob");
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, shard: { [domain]: peerEntry } },
    ],
    domain,
  );
  const before = await resolver.resolveDetailed(domain);
  assert.equal(before.viaRootId, "community-alt-root");
  resolver.setRoots([PRIMARY]);
  await assert.rejects(() => resolver.resolve(domain), /domain not registered/);
  resolver.setRoots([PRIMARY, PEER]);
  assert.equal((await resolver.resolve(domain)).owner, "bob");
});

// --- Step 3: conflict rules + attribution + diagnostics --------------

import {
  siteZstUrl,
} from "../src/lib/registry.js";
import type { RegistryEntry } from "../src/lib/types.js";
import { renderResolutionNoteHtml } from "../src/lib/network/roots-ui.js";

test("conflict: primary wins always; the peer claim is recorded as superseded-by-primary", async () => {
  const domain = "computers.edu";
  const primaryEntry = await entryFor(domain, "gh:alice/arknetz-site-computers-edu", "alice");
  const peerEntry = await entryFor(domain, "gh:mallory/arknetz-site-computers-edu", "mallory");
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: { [domain]: primaryEntry } },
      { root: PEER, shard: { [domain]: peerEntry } },
    ],
    domain,
  );
  const res = await resolver.resolveDetailed(domain);
  assert.equal(res.entry.owner, "alice");
  assert.equal(res.viaRootId, "stanbeyond-main");
  assert.deepEqual(res.conflicts, [
    { rootId: "community-alt-root", repo: "community/alt-root", label: "Community alt root" },
  ]);
  assert.ok(
    res.attempts.some((a) => a.rootId === "community-alt-root" && a.outcome === "superseded-by-primary"),
    JSON.stringify(res.attempts),
  );
});

test("conflict: first peer wins among peers; the later claim is superseded-by-peer", async () => {
  const domain = "two-peers.edu";
  const first = await entryFor(domain, "gh:bob/arknetz-site-two-peers-edu", "bob");
  const second = await entryFor(domain, "gh:carol/arknetz-site-two-peers-edu", "carol");
  const { resolver } = await buildResolver(
    [
      { root: PRIMARY, shard: {} },
      { root: PEER, shard: { [domain]: first } },
      { root: PEER2, shard: { [domain]: second } },
    ],
    domain,
  );
  const res = await resolver.resolveDetailed(domain);
  assert.equal(res.entry.owner, "bob");
  assert.equal(res.viaRootId, "community-alt-root");
  assert.deepEqual(res.conflicts, [
    { rootId: "example-third-root", repo: "example/third-root", label: "Third root" },
  ]);
  assert.ok(
    res.attempts.some((a) => a.rootId === "example-third-root" && a.outcome === "superseded-by-peer"),
    JSON.stringify(res.attempts),
  );
});

test("loadSiteDetailed returns the site plus the resolution story", async () => {
  const domain = "peer-site.edu";
  const peerEntry = await entryFor(domain, "gh:bob/arknetz-site-peer-site-edu", "bob");
  const site = { domain, title: "Peer Site", blocks: [{ type: "p", text: "hi" }] };
  // The builder serves shards; the site doc needs its own mapping, so
  // build a second resolver whose fetch maps also carry the site zst.
  const manifest = parseManifest(manifestFor(PEER));
  const zstUrl = await registryShardZstUrlForRoot(manifest, domain);
  const siteZst = siteZstUrl(peerEntry as unknown as RegistryEntry);
  const fetcher = new CachedFetcher(
    createMemoryCacheStore(),
    strictMockFetch({
      [PEER.manifestUrl]: { status: 200, body: JSON.stringify(manifestFor(PEER)) },
    }),
    mockFetchBytes2({
      [zstUrl]: await compressJson({ [domain]: peerEntry }),
      [siteZst]: await compressJson(site),
    }),
  );
  const resolver = new RegistryResolver(fetcher, { roots: [PRIMARY, PEER] });
  const loaded = await resolver.loadSiteDetailed(domain);
  assert.equal(loaded.site.title, "Peer Site");
  assert.equal(loaded.viaRootId, "community-alt-root");
  assert.equal(loaded.entry.owner, "bob");
  assert.deepEqual(loaded.conflicts, []);
});

test("renderResolutionNoteHtml: silent for a plain primary hit", () => {
  const html = renderResolutionNoteHtml({
    entry: { domain: "computers.edu", backend: "gh:alice/x", shard: "a", owner: "alice" },
    viaRootId: "stanbeyond-main",
    viaRepo: "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root",
    viaLabel: "Stanley / main root",
    viaKind: "root",
    attempts: [
      { rootId: "stanbeyond-main", rootRepo: "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root", kind: "manifest", outcome: "hit" },
      { rootId: "stanbeyond-main", rootRepo: "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root", kind: "shard", outcome: "hit" },
    ],
    conflicts: [],
  });
  assert.equal(html, "");
});

test("renderResolutionNoteHtml: peer answer is attributed and diagnostics list the attempts", () => {
  const html = renderResolutionNoteHtml({
    entry: { domain: "peer-only.edu", backend: "gh:bob/x", shard: "a", owner: "bob" },
    viaRootId: "community-alt-root",
    viaRepo: "community/alt-root",
    viaLabel: "Community alt root",
    viaKind: "root",
    attempts: [
      { rootId: "stanbeyond-main", rootRepo: "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root", kind: "shard", outcome: "miss" },
      { rootId: "community-alt-root", rootRepo: "community/alt-root", kind: "shard", outcome: "hit" },
    ],
    conflicts: [],
  });
  assert.match(html, /Resolved via the Community alt root \(community\/alt-root\)/);
  assert.match(html, /primary root has no entry/);
  assert.match(html, /Resolution details/);
  assert.match(html, /stanbeyond-main — shard: miss/);
  assert.match(html, /community-alt-root — shard: hit/);
});

test("renderResolutionNoteHtml: a domain claimed in two roots names both roots, primary still wins", () => {
  const html = renderResolutionNoteHtml({
    entry: { domain: "computers.edu", backend: "gh:alice/x", shard: "a", owner: "alice" },
    viaRootId: "stanbeyond-main",
    viaRepo: "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root",
    viaLabel: "Stanley / main root",
    viaKind: "root",
    attempts: [
      { rootId: "stanbeyond-main", rootRepo: "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root", kind: "shard", outcome: "hit" },
      { rootId: "community-alt-root", rootRepo: "community/alt-root", kind: "shard", outcome: "superseded-by-primary" },
    ],
    conflicts: [{ rootId: "community-alt-root", repo: "community/alt-root", label: "Community alt root" }],
  });
  assert.match(html, /Also claimed by Community alt root \(community\/alt-root\)/);
  assert.match(html, /Stanley \/ main root \(PropTheRtRevDrSirStanleyG05\/arknetz-protocol-root\) entry wins/);
  assert.match(html, /not shown as an alternative site/);
  assert.doesNotMatch(html, /Resolved via/);
});

test("renderResolutionNoteHtml: a Wayback answer is labelled archived with its snapshot date", () => {
  const html = renderResolutionNoteHtml({
    entry: { domain: "gone.edu", backend: "gh:alice/x", shard: "a", owner: "alice" },
    viaRootId: "wayback",
    viaRepo: "",
    viaLabel: "Wayback Machine snapshot",
    viaKind: "wayback",
    snapshot: { timestamp: "20261120120000", displayDate: "2026-11-20 12:00 UTC", url: "https://web.archive.org/web/20261120120000id_/https://example.invalid/x" },
    attempts: [
      { rootId: "stanbeyond-main", rootRepo: "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root", kind: "shard", outcome: "miss" },
      { rootId: "wayback", rootRepo: "", kind: "wayback", outcome: "wayback-hit", detail: "snapshot 2026-11-20 12:00 UTC" },
    ],
    conflicts: [],
  });
  assert.match(html, /Archived copy — restored from a Wayback Machine snapshot dated 2026-11-20 12:00 UTC/);
  assert.match(html, /not a live registration/);
  assert.doesNotMatch(html, /Resolved via/);
});

// --- Step 4: Wayback as the documented last resort ------------------

import {
  WAYBACK_CDX_BASE,
  buildCdxUrl,
  snapshotDisplayDate,
  waybackIdUrlFor,
} from "../src/lib/network/wayback.js";
import type { NetworkFetch } from "../src/lib/network/backends.js";

/**
 * Build a single-root resolver whose primary shard misses, plus a mock
 * Wayback CDX fetch. `archived` maps a shard URL (zst or plain) to the
 * snapshot rows the CDX API returns for it; `snapshotBodies` maps an
 * id_ URL to the snapshot bytes/text the resolver then fetches.
 */
async function buildWaybackResolver(opts: {
  domain: string;
  archivedZst?: Record<string, unknown>;
  archivedPlain?: Record<string, unknown>;
  cdxZstRows?: unknown[][];
  cdxPlainRows?: unknown[][];
  snapshotZstBytes?: Uint8Array | null;
  snapshotPlainBody?: string | null;
}): Promise<{ resolver: RegistryResolver; seenWayback: string[] }> {
  const { domain } = opts;
  const manifest = defaultManifest();
  const zstUrl = await registryShardZstUrlForRoot(manifest, domain);
  const plainUrl = await registryShardUrlForRoot(manifest, domain);
  const header = ["timestamp", "original", "statuscode", "mimetype", "digest"];
  const seenWayback: string[] = [];
  const waybackFetch: NetworkFetch = async (url) => {
    seenWayback.push(url);
    if (url.startsWith(WAYBACK_CDX_BASE)) {
      const target = new URL(url).searchParams.get("url") ?? "";
      const rows =
        target === zstUrl
          ? (opts.cdxZstRows ?? [header])
          : target === plainUrl
            ? (opts.cdxPlainRows ?? [header])
            : [header];
      return {
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(rows),
      };
    }
    throw new Error(`unexpected Wayback fetch: ${url}`);
  };
  const fetchMap: Record<string, { status: number; body: string }> = {};
  const bytesMap: Record<string, Uint8Array> = {};
  // Primary shard: empty (miss) on both forms.
  bytesMap[zstUrl] = await compressJson({});
  if (opts.archivedZst !== undefined) {
    const snap = { timestamp: "20261120120000", original: zstUrl };
    const idUrl = waybackIdUrlFor(snap);
    bytesMap[idUrl] =
      opts.snapshotZstBytes === null
        ? new Uint8Array(0)
        : (opts.snapshotZstBytes ?? (await compressJson(opts.archivedZst)));
    if (opts.cdxZstRows === undefined) {
      opts.cdxZstRows = [header, ["20261120120000", zstUrl, "200", "application/zstd", "abc"]];
    }
  }
  if (opts.archivedPlain !== undefined) {
    const snap = { timestamp: "20261115090000", original: plainUrl };
    const idUrl = waybackIdUrlFor(snap);
    fetchMap[idUrl] = {
      status: 200,
      body: opts.snapshotPlainBody === null ? "not json" : (opts.snapshotPlainBody ?? JSON.stringify(opts.archivedPlain)),
    };
    if (opts.cdxPlainRows === undefined) {
      opts.cdxPlainRows = [header, ["20261115090000", plainUrl, "200", "application/json", "def"]];
    }
  }
  const fetcher = new CachedFetcher(
    createMemoryCacheStore(),
    strictMockFetch(fetchMap),
    mockFetchBytes2(bytesMap),
  );
  return {
    resolver: new RegistryResolver(fetcher, { roots: [PRIMARY], waybackFetch }),
    seenWayback,
  };
}

test("Wayback tail: an archived primary shard resolves the domain, labelled archived", async () => {
  const domain = "gone.edu";
  const entry = await entryFor(domain, "gh:alice/arknetz-site-gone-edu", "alice");
  const { resolver, seenWayback } = await buildWaybackResolver({
    domain,
    archivedZst: { [domain]: entry },
  });
  const res = await resolver.resolveDetailed(domain);
  assert.equal(res.entry.owner, "alice");
  assert.equal(res.viaKind, "wayback");
  assert.equal(res.viaRootId, "wayback");
  assert.equal(res.viaLabel, "Wayback Machine snapshot");
  assert.equal(res.snapshot?.timestamp, "20261120120000");
  assert.equal(res.snapshot?.displayDate, snapshotDisplayDate({ timestamp: "20261120120000", original: "", statuscode: 200, mimetype: "", waybackUrl: "", idUrl: "" }));
  assert.match(res.snapshot?.displayDate ?? "", /2026-11-20 12:00 UTC/);
  assert.ok(res.attempts.some((a) => a.kind === "wayback" && a.outcome === "wayback-hit"), JSON.stringify(res.attempts));
  assert.ok(seenWayback.some((u) => u.startsWith(WAYBACK_CDX_BASE)), "no CDX lookup ran");
  assert.deepEqual(res.conflicts, []);
});

test("Wayback tail: no snapshot anywhere still throws 'domain not registered'", async () => {
  const domain = "never-existed.edu";
  const { resolver } = await buildWaybackResolver({ domain });
  await assert.rejects(() => resolver.resolve(domain), /domain not registered: never-existed\.edu/);
  const detailed = await resolver.resolveDetailed(domain).catch((e: Error) => e);
  assert.match(String(detailed), /domain not registered/);
});

test("Wayback tail: a snapshot shard without the entry is a miss, not an answer", async () => {
  const domain = "not-in-snapshot.edu";
  const { resolver } = await buildWaybackResolver({
    domain,
    archivedZst: { "someone-else.edu": await entryFor("someone-else.edu", "gh:x/y", "x") },
  });
  await assert.rejects(() => resolver.resolve(domain), /domain not registered/);
});

test("Wayback tail: plain snapshot is tried when the zst has no snapshot", async () => {
  const domain = "plain-only.edu";
  const entry = await entryFor(domain, "gh:alice/arknetz-site-plain-only-edu", "alice");
  const { resolver } = await buildWaybackResolver({
    domain,
    archivedPlain: { [domain]: entry },
  });
  const res = await resolver.resolveDetailed(domain);
  assert.equal(res.entry.owner, "alice");
  assert.equal(res.viaKind, "wayback");
  assert.equal(res.snapshot?.timestamp, "20261115090000");
  assert.ok(
    res.attempts.some((a) => a.kind === "wayback" && a.outcome === "wayback-miss" && (a.detail ?? "").includes("no Wayback Machine snapshot")),
    JSON.stringify(res.attempts),
  );
});

test("Wayback tail: the primary root is tried first — a live peer answer beats the archive", async () => {
  const domain = "peer-live.edu";
  const peerEntry = await entryFor(domain, "gh:bob/arknetz-site-peer-live-edu", "bob");
  const manifest = parseManifest(manifestFor(PEER));
  const zstUrl = await registryShardZstUrlForRoot(manifest, domain);
  const fetcher = new CachedFetcher(
    createMemoryCacheStore(),
    strictMockFetch({
      [PEER.manifestUrl]: { status: 200, body: JSON.stringify(manifestFor(PEER)) },
    }),
    mockFetchBytes2({ [zstUrl]: await compressJson({ [domain]: peerEntry }) }),
  );
  // CDX would answer, but the peer already resolves — the tail must
  // never run. A waybackFetch that throws proves it.
  const waybackFetch: NetworkFetch = async () => {
    throw new Error("Wayback must not be consulted when a root resolves");
  };
  const resolver = new RegistryResolver(fetcher, { roots: [PRIMARY, PEER], waybackFetch });
  const res = await resolver.resolveDetailed(domain);
  assert.equal(res.viaKind, "root");
  assert.equal(res.viaRootId, "community-alt-root");
  assert.ok(!res.attempts.some((a) => a.kind === "wayback")), JSON.stringify(res.attempts);
});

test("buildCdxUrl targets the primary shard URL for the tail lookup", async () => {
  const domain = "gone.edu";
  const manifest = defaultManifest();
  const zstUrl = await registryShardZstUrlForRoot(manifest, domain);
  const cdx = new URL(buildCdxUrl(zstUrl));
  assert.equal(cdx.searchParams.get("url"), zstUrl);
  assert.equal(cdx.searchParams.get("output"), "json");
});
