// Bug hunt 10 sweep — defects on the least-recently-exercised surfaces
// (Watch / comments / stats / domains / backends / offline / search /
// teams) plus remaining error-copy corners. Each test failed before
// its fix. No network: every fetch is mocked.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ArknetzBundleError,
  BUNDLE_MANIFEST_PATH,
  buildZip,
  collectMediaRefs,
  crc32,
  openBundle,
  packSiteOffline,
  rewriteOfflineDoc,
} from "../src/lib/viewer/offline.js";
import type { SiteDocument } from "../src/lib/types.js";
import {
  buildCommentTree,
  canModerate,
  flattenTree,
  type Comment,
} from "../src/lib/viewer/comments.js";
import {
  createMemoryProgressStore,
  formatTimestamp,
  resumePosition,
  saveProgress,
} from "../src/lib/viewer/streaming.js";
import {
  createMemoryPingStore,
  dayCounts,
  defaultTelemetrySettings,
  emptyStats,
  fetchIaPlayCount,
  parseViewPing,
  rollupPings,
} from "../src/lib/viewer/stats.js";
import { mountStatsPanel } from "../src/lib/viewer/stats-panel.js";
import {
  buildTrendingFeed,
  createMetadataCard,
  LocalSearchIndex,
  tokenize,
} from "../src/lib/viewer/search.js";
import { canEditPath, WRITER_ROLE } from "../src/lib/roles.js";
import { renderBackendsPanelHtml } from "../src/lib/network/backends-panel.js";
import { mirrorStatusView } from "../src/lib/network/backends-ui.js";
import { buildClaimViewModel } from "../src/lib/domains-ui.js";
import { collectDroppedFiles } from "../src/lib/drive/drive-ui.js";
import { fetchWithWaybackFailover } from "../src/lib/network/wayback.js";

// --- Offline bundles -------------------------------------------------------

const SUB_POSTER = "https://archive.org/download/demo/sub.webp";

function docWithSubPage(): SiteDocument {
  return {
    domain: "cinema.orion",
    title: "Indie Cinema",
    blocks: [{ type: "h1", text: "Welcome" }],
    pages: {
      about: {
        domain: "cinema.orion",
        title: "About",
        blocks: [{ type: "img", src: SUB_POSTER, alt: "Sub-page poster" }],
      },
    },
  };
}

test("hunt10 offline: sub-page media is collected, packed and rewritten", () => {
  const doc = docWithSubPage();
  assert.deepEqual(collectMediaRefs(doc), [SUB_POSTER]);
  const packed = packSiteOffline(doc, [
    { hotlink: SUB_POSTER, bytes: new TextEncoder().encode("webp"), mime: "image/webp" },
  ]);
  assert.equal(packed.cachedCount, 1);
  assert.equal(packed.missingCount, 0);
  const opened = openBundle(packed.bytes);
  const rewritten = rewriteOfflineDoc(opened, opened.mediaUrls);
  assert.match(rewritten.pages!.about!.blocks[0]!.src!, /^arknetz:\/\/offline\//);
});

test("hunt10 offline: a malformed manifest is a bundle error, never a raw TypeError", () => {
  for (const manifest of ["null", "[]", JSON.stringify({ format: "arknetz-bundle", version: 1, media: "nope", files: [] })]) {
    const bytes = new TextEncoder().encode(manifest);
    const zip = buildZip([{ path: BUNDLE_MANIFEST_PATH, data: bytes, crc: crc32(bytes) }]);
    assert.throws(
      () => openBundle(zip),
      (e: unknown) => e instanceof ArknetzBundleError,
      `manifest ${manifest} must throw ArknetzBundleError`,
    );
  }
});

// --- Comments --------------------------------------------------------------

function comment(id: string, parentId: string | null, createdAt: number): Comment {
  return {
    id, parentId, domain: "cinema.orion", pagePath: "index",
    author: { login: "alice" }, body: `body ${id}`, createdAt,
    status: "visible", reactions: [],
  };
}

test("hunt10 comments: a parent cycle / self-parent never makes comments vanish", () => {
  const tree = buildCommentTree([
    comment("a", "b", 1),
    comment("b", "a", 2),
    comment("c", "c", 3),
    comment("d", null, 4),
  ]);
  assert.deepEqual(flattenTree(tree).map((c) => c.id).sort(), ["a", "b", "c", "d"]);
});

test("hunt10 comments: depth is right even when a reply predates its parent", () => {
  // Clock skew / mirror rebuild: children stamped before parents.
  const chain = [
    comment("n0", null, 100),
    comment("n1", "n0", 90),
    comment("n2", "n1", 80),
    comment("n3", "n2", 70),
    comment("n4", "n3", 60),
    comment("n5", "n4", 50),
  ];
  const tree = buildCommentTree(chain);
  const depths = new Map<string, number>();
  const walk = (nodes: ReturnType<typeof buildCommentTree>) => {
    for (const n of nodes) { depths.set(n.comment.id, n.depth); walk(n.children); }
  };
  walk(tree);
  assert.equal(depths.get("n4"), 4);
  assert.equal(depths.get("n5"), 4, "reply past the cap flattens to depth 4");
  assert.equal(flattenTree(tree).length, 6);
});

test("hunt10 comments: duplicate ids keep every comment", () => {
  const tree = buildCommentTree([comment("x", null, 1), comment("x", null, 2)]);
  assert.equal(flattenTree(tree).length, 2);
});

test("hunt10 comments: the site owner moderates regardless of login case", () => {
  assert.equal(canModerate({ viewerLogin: "Alice", siteOwner: "alice" }), true);
  assert.equal(canModerate({ viewerLogin: "mallory", siteOwner: "alice" }), false);
});

// --- Watch / streaming -----------------------------------------------------

test("hunt10 watch: a short episode is not 'watched' at position zero", async () => {
  const store = createMemoryProgressStore();
  const p = await saveProgress(store, "trailer", 0, 8);
  assert.equal(p.watched, false);
  const nearEnd = await saveProgress(store, "trailer", 7, 8);
  assert.equal(nearEnd.watched, true);
});

test("hunt10 watch: resume percent never exceeds 100 and NaN formats as 0:00", async () => {
  const store = createMemoryProgressStore();
  await store.put({ episodeId: "e1", positionSeconds: 500, durationSeconds: 100, watched: false, updatedAt: 1 });
  const resume = await resumePosition(store, "e1");
  assert.equal(resume?.percent, 100);
  assert.equal(formatTimestamp(Number.NaN), "0:00");
  assert.equal(formatTimestamp(Number.POSITIVE_INFINITY), "0:00");
});

// --- Stats -----------------------------------------------------------------

test("hunt10 stats: VIEW_PING duplicates sum, fractions and empty pings are ignored", () => {
  assert.deepEqual(
    parseViewPing("VIEW_PING: 2026-11-15 | index:1, index:2, about:1.5"),
    { day: "2026-11-15", counts: { index: 3 } },
  );
  assert.equal(parseViewPing("VIEW_PING: 2026-11-15 | index:0"), null);
  const { deleteIssueNumbers, ignored } = rollupPings("cinema.orion", [
    { number: 1, body: "VIEW_PING: 2026-11-15 | index:0" },
  ]);
  assert.deepEqual(deleteIssueNumbers, [], "an empty ping must not be deleted as tallied");
  assert.equal(ignored, 1);
});

test("hunt10 stats: a page name containing '|' survives dayCounts", async () => {
  const store = createMemoryPingStore();
  await store.increment("2026-11-15", "blog|hello");
  assert.deepEqual(await dayCounts(store, "2026-11-15"), { "blog|hello": 1 });
});

test("hunt10 stats: IA play count with a non-JSON body returns a reason, never throws", async () => {
  const settings = { ...defaultTelemetrySettings(), allowIaPlayCounts: true };
  const badJson = async () => ({
    status: 200,
    text: async () => "<html>not json</html>",
    json: async () => { throw new SyntaxError("Unexpected token < in JSON"); },
  });
  const r = await fetchIaPlayCount(badJson as never, "demo-item", settings);
  assert.equal(r.plays, null);
  assert.match(r.reason ?? "", /archive\.org|Internet Archive/i);
  assert.doesNotMatch(r.reason ?? "", /SyntaxError|Unexpected token/);
});

class FakeEl {
  #html = "";
  #listeners = new Map<string, Array<() => void>>();
  #children = new Map<string, FakeEl>();
  focused = false;
  constructor(public readonly id = "") {}
  get innerHTML(): string { return this.#html; }
  set innerHTML(v: string) {
    this.#html = v;
    this.#children.clear();
    for (const m of v.matchAll(/id="([^"]+)"/g)) {
      if (!this.#children.has(m[1]!)) this.#children.set(m[1]!, new FakeEl(m[1]!));
    }
  }
  querySelector<T>(selector: string): T | null {
    const m = /^#([\w-]+)$/.exec(selector);
    return ((m ? this.#children.get(m[1]!) : undefined) ?? null) as unknown as T | null;
  }
  addEventListener(type: string, fn: () => void): void {
    const list = this.#listeners.get(type) ?? [];
    list.push(fn);
    this.#listeners.set(type, list);
  }
  click(): void { for (const fn of this.#listeners.get("click") ?? []) fn(); }
  focus(): void { this.focused = true; }
}

test("hunt10 stats panel: toggling restores focus to the toggle button", () => {
  const root = new FakeEl("root");
  mountStatsPanel(root as unknown as HTMLElement, {
    stats: emptyStats("cinema.orion"),
    settings: defaultTelemetrySettings(),
  });
  root.querySelector<FakeEl>("#an-stats-toggle-strict-offline")!.click();
  assert.equal(
    root.querySelector<FakeEl>("#an-stats-toggle-strict-offline")!.focused,
    true,
    "re-render must not drop keyboard focus to the body",
  );
});

// --- Search / feeds --------------------------------------------------------

test("hunt10 search: non-ASCII titles are searchable", () => {
  assert.deepEqual(tokenize("Café Über"), ["café", "über"]);
  const index = new LocalSearchIndex();
  index.addCard(createMetadataCard({
    domain: "cafe.orion", title: "Café Culture", category: "food", updated_timestamp: 1,
  }));
  assert.equal(index.search("café").length, 1);
});

test("hunt10 search: repeated query terms and a negative limit behave sanely", () => {
  const index = new LocalSearchIndex();
  index.addCard(createMetadataCard({
    domain: "comp.orion", title: "Computers", category: "tech", updated_timestamp: 1,
  }));
  const once = index.search("computers")[0]!;
  const twice = index.search("computers computers")[0]!;
  assert.equal(twice.score, once.score);
  assert.deepEqual(index.search("computers", { limit: -1 }), []);
});

test("hunt10 trending: duplicate activity rows for one site merge into one entry", () => {
  const card = createMetadataCard({
    domain: "cinema.orion", title: "Cinema", category: "film", updated_timestamp: 1,
  });
  const now = 1_700_000_000;
  const feed = buildTrendingFeed([card], [
    { domain: "cinema.orion", comments: 2, reactions: 1, lastActivityAt: now - 10 },
    { domain: "cinema.orion", comments: 3, reactions: 0, lastActivityAt: now - 5 },
  ], now);
  assert.equal(feed.length, 1);
  assert.equal(feed[0]!.activityScore, 6);
});

// --- Teams / roles ---------------------------------------------------------

test("hunt10 roles: allowed_paths cannot be escaped with .. or a leading slash", () => {
  assert.equal(canEditPath(WRITER_ROLE, "blog/hello"), true);
  assert.equal(canEditPath(WRITER_ROLE, "blog/../about"), false);
  assert.equal(canEditPath(WRITER_ROLE, "/blog/hello"), true);
  assert.equal(canEditPath(WRITER_ROLE, "blog//../about"), false);
});

test("hunt10 roles: allowed_paths flag with no patterns fails closed", () => {
  const role = { name: "writer", flags: ["allowed_paths" as const], allowedPaths: [] };
  assert.equal(canEditPath(role, "blog/hello"), false);
});

// --- Backends / mirrors ----------------------------------------------------

test("hunt10 backends: ipfs is not described as linkable in Accounts", () => {
  const html = renderBackendsPanelHtml({ projectFlags: {}, linked: {} });
  const ipfsRow = html.split("<li>").find((r) => r.includes("ipfs:")) ?? "";
  assert.doesNotMatch(ipfsRow, /sign in in Accounts to link it/);
});

test("hunt10 mirrors: summary counts only the attempts that actually failed", () => {
  const vm = mirrorStatusView([
    { uri: "gh:a/site", url: "https://x/a", status: 404, ms: 1 },
    { uri: "gh:b/site", url: "https://x/b", status: 200, ms: 1 },
  ]);
  assert.match(vm.summary, /after 1 mirror\(s\) failed/);
  const vm2 = mirrorStatusView([
    { uri: "gh:a/site", url: "https://x/a", status: 200, ms: 1 },
    { uri: "gh:b/site", url: "https://x/b", status: 200, ms: 1 },
  ]);
  assert.doesNotMatch(vm2.summary, /failed/);
});

// --- Domains claim copy ----------------------------------------------------

test("hunt10 domains: unchecked availability is never claimed as available", () => {
  const vm = buildClaimViewModel("computers.edu", { signedIn: true, termsAccepted: true });
  assert.doesNotMatch(vm.message, /is available/);
  assert.match(vm.message, /check/i);
});

// --- Error-copy corners ----------------------------------------------------

test("hunt10 drive: a dropped file that cannot be read shows no raw exception", async () => {
  const entry = {
    isFile: true,
    isDirectory: false,
    fullPath: "/secret.txt",
    file: (_ok: unknown, err: (e: unknown) => void) =>
      err(Object.assign(new Error("The requested file could not be read"), { name: "NotReadableError" })),
  };
  await assert.rejects(
    () => collectDroppedFiles({
      items: [{ kind: "file", webkitGetAsEntry: () => entry, getAsFile: () => null }],
    } as never),
    (e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      assert.match(msg, /secret\.txt/);
      assert.doesNotMatch(msg, /NotReadableError|Error:/);
      return true;
    },
  );
});

test("hunt10 wayback: failover failure copy carries no raw exception text", async () => {
  const fetchFn = async () => { throw new TypeError("Failed to fetch"); };
  await assert.rejects(
    () => fetchWithWaybackFailover("https://example.com/site.json", fetchFn as never),
    (e: unknown) => {
      const msg = e instanceof Error ? e.message : String(e);
      assert.doesNotMatch(msg, /TypeError|Failed to fetch/);
      assert.match(msg, /Wayback/);
      return true;
    },
  );
});
