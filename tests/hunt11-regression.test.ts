// Tests: bug hunt 11 regression — hunt-10 changes re-verified, plus
// adjacent corners hunts 9-10 did not reach in the same code paths
// (nested mailing lists, duplicate/empty list plans, corrupt list
// files, live site-doc domain mismatch, invalid mirror URIs, and
// same-class sweep corners). Each defect test failed before its fix.
// ALL network is mocked. No real GitHub / archive.org call is made.
import test from "node:test";
import assert from "node:assert/strict";
import { CachedFetcher, createMemoryCacheStore } from "../src/lib/cache.js";
import { MirrorReadError, readWithMirrors } from "../src/lib/network/backends.js";
import type { NetworkFetch } from "../src/lib/network/backends.js";
import {
  RegistryResolver,
  registryShardZstUrl,
  shardForDomain,
  siteRawUrl,
  siteZstUrl,
} from "../src/lib/registry.js";
import { parseRootList } from "../src/lib/roots.js";
import { compressJson } from "../src/lib/zstd.js";
import { newDraft, planMailSend, type MailDraft } from "../src/lib/mail/compose.js";
import { sha256Hex } from "../src/lib/mail/delivery.js";
import {
  MailListStore,
  envelopeFromPointerDelivery,
  loadMailListStore,
} from "../src/lib/mail/lists.js";
import type { MailAddress, PointerDelivery } from "../src/lib/mail/types.js";
import { canEditPath, WRITER_ROLE } from "../src/lib/roles.js";
import { LocalSearchIndex, createMetadataCard, tokenize } from "../src/lib/viewer/search.js";
import {
  defaultTelemetrySettings,
  fetchIaPlayCount,
} from "../src/lib/viewer/stats.js";
import {
  createMemoryProgressStore,
  resumePosition,
  saveProgress,
} from "../src/lib/viewer/streaming.js";

const ALICE = "alice@computers.edu" as MailAddress;
const BOB = "bob@computers.edu" as MailAddress;
const CAROL = "carol@computers.edu" as MailAddress;
const DAVE = "dave@computers.edu" as MailAddress;

function list(address: string, members: MailAddress[]) {
  return {
    address,
    name: address.split("@")[0] as string,
    domain: address.split("@")[1] as string,
    members,
    owner: ALICE,
    updatedAt: 1,
  };
}

function draftWith(over: Partial<MailDraft>): MailDraft {
  return { ...newDraft(ALICE), subject: "Hello", body: "Body text.", ...over };
}

// --- mailing lists: adjacent corners ----------------------------------------

test("hunt11 mail: a list nested inside another list expands to people, cycles terminate", () => {
  const store = new MailListStore([
    list("staff@computers.edu", ["team@computers.edu" as MailAddress, BOB]),
    list("team@computers.edu", [CAROL, "staff@computers.edu" as MailAddress]),
  ]);
  const plan = planMailSend(draftWith({ to: ["staff@computers.edu"] }), store);
  assert.equal(plan.kind, "expanded");
  // Carol arrives through the nested team list; the staff->team->staff
  // cycle adds nobody twice and does not hang.
  assert.deepEqual([...plan.draft.to].sort(), [BOB, CAROL].sort());
  assert.equal(plan.recipientCount, 2);
  assert.match(plan.previewCopy ?? "", /carol@computers\.edu/);
  assert.doesNotMatch(plan.previewCopy ?? "", /team@computers\.edu is a mailing list — it will go to/);
});

test("hunt11 mail: a nested list in BCC stays BCC through the nesting", () => {
  const store = new MailListStore([
    list("staff@computers.edu", ["team@computers.edu" as MailAddress]),
    list("team@computers.edu", [CAROL]),
  ]);
  const plan = planMailSend(draftWith({ to: [BOB], bcc: ["staff@computers.edu"] }), store);
  assert.deepEqual(plan.draft.to, [BOB]);
  assert.deepEqual(plan.draft.bcc, [CAROL]);
});

test("hunt11 mail: a list member that is an unknown list refuses instead of being mailed as a person", () => {
  const store = new MailListStore([
    list("staff@computers.edu", ["announce@computers.edu" as MailAddress, BOB]),
  ]);
  const plan = planMailSend(draftWith({ to: ["staff@computers.edu"] }), store);
  assert.equal(plan.kind, "unknown-lists");
  assert.deepEqual(plan.unknownLists, ["announce@computers.edu"]);
  assert.match(plan.previewCopy ?? "", /will not send/);
});

test("hunt11 mail: the same list twice is one expansion, never a '0 people' line", () => {
  const store = new MailListStore([list("staff@computers.edu", [ALICE, BOB, CAROL])]);
  const plan = planMailSend(
    draftWith({ to: ["staff@computers.edu"], cc: ["staff@computers.edu"] }),
    store,
  );
  assert.equal(plan.expansions.length, 1);
  assert.equal(plan.recipientCount, 2);
  assert.doesNotMatch(plan.previewCopy ?? "", /0 people/);
});

test("hunt11 mail: an unknown list named twice is reported once", () => {
  const store = new MailListStore([list("staff@computers.edu", [BOB])]);
  const plan = planMailSend(
    draftWith({ to: ["all@computers.edu"], cc: ["all@computers.edu"] }),
    store,
  );
  assert.equal(plan.kind, "unknown-lists");
  assert.deepEqual(plan.unknownLists, ["all@computers.edu"]);
  assert.equal((plan.previewCopy ?? "").match(/all@computers\.edu/g)?.length, 1);
});

test("hunt11 mail: a list with nobody to receive (sender-only / empty) refuses plainly", () => {
  for (const members of [[ALICE], []] as MailAddress[][]) {
    const store = new MailListStore([list("staff@computers.edu", members)]);
    const plan = planMailSend(draftWith({ to: ["staff@computers.edu"] }), store);
    assert.equal(plan.kind, "no-recipients");
    assert.equal(plan.recipientCount, 0);
    assert.match(plan.previewCopy ?? "", /nobody would receive/);
    assert.match(plan.previewCopy ?? "", /will not send/);
  }
  // …but alongside a real recipient it just adds nobody, and says so.
  const store = new MailListStore([list("staff@computers.edu", [ALICE])]);
  const plan = planMailSend(draftWith({ to: ["staff@computers.edu", DAVE] }), store);
  assert.equal(plan.kind, "expanded");
  assert.deepEqual(plan.draft.to, [DAVE]);
  assert.match(plan.previewCopy ?? "", /adds no recipients/);
});

test("hunt11 mail: loadMailListStore falls back to plain when the .zst is corrupt", async () => {
  const listsDoc = { lists: [list("staff@computers.edu", [BOB])] };
  const store = await loadMailListStore(
    ["computers.edu"],
    async () => "gh:alice/arknetz-site-computers-edu",
    {
      fetchBytes: async () => new Uint8Array([1, 2, 3, 4]),
      fetchText: async () => JSON.stringify(listsDoc),
    },
  );
  assert.equal(store.size, 1);
  assert.deepEqual(store.expand("staff@computers.edu"), [BOB]);
});

test("hunt11 mail: one malformed list entry does not lose the domain's other lists", async () => {
  const listsDoc = { lists: [{ nope: true }, list("staff@computers.edu", [BOB])] };
  for (const io of [
    {
      fetchBytes: async () => compressJson(listsDoc),
      fetchText: async () => null,
    },
    {
      fetchBytes: async () => null,
      fetchText: async () => JSON.stringify(listsDoc),
    },
  ]) {
    const store = await loadMailListStore(
      ["computers.edu"],
      async () => "gh:alice/arknetz-site-computers-edu",
      io,
    );
    assert.equal(store.size, 1);
    assert.deepEqual(store.expand("staff@computers.edu"), [BOB]);
  }
});

test("hunt11 mail: a pointer payload that is not an envelope object refuses plainly, no raw TypeError", async () => {
  const payload = "null";
  const delivery: PointerDelivery = {
    recipient: BOB,
    pointer: {
      kind: "arknetz-mail-pointer/1",
      payloadRef: "gh:alicedev/mail-outbox#msg-1",
      payloadSha256: await sha256Hex(payload),
      payloadBytes: payload.length,
      messageId: "msg-1",
      threadId: "thread-1",
    },
    wrappedKey: { fingerprint: "f", ephemeralPublicKeyB64: "e", wrappedKeyB64: "k" },
  };
  await assert.rejects(
    () => envelopeFromPointerDelivery(delivery, payload, BOB),
    (err: Error) => {
      assert.doesNotMatch(err.message, /Cannot read properties/);
      assert.match(err.message, /refusing/);
      return true;
    },
  );
});

// --- site-doc loading: live domain mismatch ---------------------------------

const SITE_DOMAIN = "gone-site.edu";

async function siteResolver(opts: {
  primaryDoc?: unknown;
  mirrorDoc?: unknown;
  plainDoc?: unknown;
}): Promise<RegistryResolver> {
  const entry = {
    domain: SITE_DOMAIN,
    backend: "gh:alice/arknetz-site-gone-site-edu",
    mirrors: ["gh:bob/mirror-repo"],
    shard: await shardForDomain(SITE_DOMAIN),
    owner: "alice",
  };
  const bytesMap: Record<string, Uint8Array> = {
    [await registryShardZstUrl(SITE_DOMAIN)]: await compressJson({ [SITE_DOMAIN]: entry }),
  };
  if (opts.primaryDoc) bytesMap[siteZstUrl(entry)] = await compressJson(opts.primaryDoc);
  if (opts.mirrorDoc) {
    bytesMap[siteZstUrl({ ...entry, backend: "gh:bob/mirror-repo" })] =
      await compressJson(opts.mirrorDoc);
  }
  const fetcher = new CachedFetcher(
    createMemoryCacheStore(),
    async (url) => ({
      status: opts.plainDoc && url === siteRawUrl(entry) ? 200 : 404,
      headers: { get: () => null },
      text: async () => JSON.stringify(opts.plainDoc ?? {}),
    }),
    async (url) => {
      const bytes = bytesMap[url];
      return {
        status: bytes ? 200 : 404,
        headers: { get: () => null },
        arrayBuffer: async () => (bytes ?? new Uint8Array(0)).buffer as ArrayBuffer,
      };
    },
  );
  const waybackFetch: NetworkFetch = async () => {
    throw new Error("archive unreachable in this test");
  };
  return new RegistryResolver(fetcher, { waybackFetch });
}

test("hunt11 wayback: a live doc for a different domain is not served as this site; the mirror wins", async () => {
  const resolver = await siteResolver({
    primaryDoc: { domain: "someone-else.edu", title: "Wrong Site", blocks: [] },
    mirrorDoc: { domain: SITE_DOMAIN, title: "Right Site", blocks: [] },
  });
  const loaded = await resolver.loadSiteDetailed(SITE_DOMAIN);
  assert.equal(loaded.site.title, "Right Site");
  assert.equal(loaded.siteSnapshot, undefined);
});

test("hunt11 wayback: live wrong-domain doc with no good mirror/archive is the plain both-fail copy", async () => {
  const resolver = await siteResolver({
    plainDoc: { domain: "someone-else.edu", title: "Wrong Site", blocks: [] },
  });
  const err = (await resolver.loadSite(SITE_DOMAIN).catch((e: Error) => e)) as Error;
  assert.match(err.message, /no archived copy is available either/);
  assert.doesNotMatch(err.message, /Wrong Site|HTTP 404|Error:/);
});

// --- readWithMirrors: invalid URI -------------------------------------------

test("hunt11 mirrors: an invalid mirror URI is a failed attempt, later mirrors still tried", async () => {
  const ok: NetworkFetch = async () => ({
    status: 200,
    headers: { get: () => null },
    text: async () => "body",
  });
  const result = await readWithMirrors(["bogus-no-prefix", "gh:alice/site/site.json"], ok);
  assert.equal(result.uri, "gh:alice/site/site.json");
  assert.equal(result.attempts.length, 2);
  assert.match(result.attempts[0]?.error ?? "", /invalid backend URI/);

  const err = await readWithMirrors(["xx:alice/site"], ok).catch((e: unknown) => e);
  assert.ok(err instanceof MirrorReadError);
  assert.match(err.message, /Could not load xx:alice\/site from any of its 1 mirror/);
  assert.equal(err.attempts.length, 1);
});

// --- hunt-10 pins re-verified ------------------------------------------------

test("hunt11 roots: parseRootList still normalises a hand-edited list to primary-first", () => {
  const root = (id: string, repo: string, primary: boolean) => ({
    id,
    repo,
    manifestUrl: `https://raw.githubusercontent.com/${repo}/main/manifest.json`,
    masterGithubUser: "alice",
    label: id,
    primary,
  });
  const parsed = parseRootList({
    version: "1",
    roots: [root("peer-a", "bob/peer-a", false), root("main", "alice/main", true), root("peer-b", "carol/peer-b", false)],
  });
  assert.deepEqual(parsed.roots.map((r) => r.id), ["main", "peer-a", "peer-b"]);
});

// --- sweep same-class corners -------------------------------------------------

test("hunt11 stats: IA play count with a null JSON body returns a reason, never throws", async () => {
  const settings = { ...defaultTelemetrySettings(), allowIaPlayCounts: true };
  const nullJson = async () => ({
    status: 200,
    text: async () => "null",
    json: async () => null,
  });
  const r = await fetchIaPlayCount(nullJson as never, "demo-item", settings);
  assert.equal(r.plays, null);
  assert.match(r.reason ?? "", /no download count|unreadable/);
});

test("hunt11 search: decomposed accents find the precomposed title (NFC)", () => {
  assert.deepEqual(tokenize("Café"), tokenize("Café"));
  const index = new LocalSearchIndex();
  index.addCard(
    createMetadataCard({ domain: "cafe.edu", title: "Café Central", tags: [], category: "food" }),
  );
  const hits = index.search("café");
  assert.equal(hits[0]?.card.domain, "cafe.edu");
});

test("hunt11 watch: NaN position/duration never stores or resumes as NaN", async () => {
  const store = createMemoryProgressStore();
  const saved = await saveProgress(store, "ep1", Number.NaN, 100);
  assert.equal(saved.positionSeconds, 0);
  const resume = await resumePosition(store, "ep1");
  assert.ok(resume);
  assert.equal(Number.isNaN(resume.percent), false);
  assert.equal(Number.isNaN(resume.remainingSeconds), false);
  const savedInf = await saveProgress(store, "ep2", 50, Number.POSITIVE_INFINITY);
  assert.equal(Number.isFinite(savedInf.durationSeconds), true);
});

test("hunt11 roles: percent-encoded .. cannot escape allowed_paths", () => {
  assert.equal(canEditPath(WRITER_ROLE, "blog/hello"), true);
  assert.equal(canEditPath(WRITER_ROLE, "blog/%2e%2e/about"), false);
  assert.equal(canEditPath(WRITER_ROLE, "blog/%2E%2E%2Fabout"), false);
});
