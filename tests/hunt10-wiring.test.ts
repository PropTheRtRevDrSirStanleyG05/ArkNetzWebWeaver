// Tests: bug hunt 10 wiring — the three recorded leftovers.
// (a) mailing lists wired into compose/send (planMailSend expansion,
//     large-list pointer path, unknown-list refusal, list loading,
//     outbox payload store, pointer receive).
// (b) site-doc-level Wayback failover in loadSite/loadSiteDetailed.
// (c) readWithMirrors thrown error is plain copy, attempts attached.
// ALL network is mocked. No real GitHub / archive.org call is made.
import test from "node:test";
import assert from "node:assert/strict";
import { createArkNetzApp } from "../src/lib/app.js";
import { CachedFetcher, createMemoryCacheStore } from "../src/lib/cache.js";
import { friendlyErrorMessage } from "../src/lib/friendly-error.js";
import { MirrorReadError, readWithMirrors } from "../src/lib/network/backends.js";
import type { NetworkFetch } from "../src/lib/network/backends.js";
import { WAYBACK_CDX_BASE, waybackIdUrlFor } from "../src/lib/network/wayback.js";
import { createPanelState, renderPanelHtml } from "../src/lib/panels.js";
import {
  RegistryResolver,
  registryShardZstUrl,
  shardForDomain,
  siteRawUrl,
  siteZstUrl,
} from "../src/lib/registry.js";
import { DEMO_SITE } from "../src/lib/sample.js";
import type { RegistryEntry, SiteDocument } from "../src/lib/types.js";
import { compressJson } from "../src/lib/zstd.js";
import {
  buildMailFromDraft,
  newDraft,
  planMailSend,
  type MailDraft,
} from "../src/lib/mail/compose.js";
import { generateMailKeypair } from "../src/lib/mail/crypto.js";
import {
  MailDelivery,
  createGithubOutboxPayloadStore,
  parsePointerIssueBody,
  type GithubApiFetch,
} from "../src/lib/mail/delivery.js";
import {
  MailListStore,
  buildLargeListOutbox,
  envelopeFromPointerDelivery,
  loadMailListStore,
  mailListsUrls,
  outboxPayloadRef,
  outboxPayloadUrl,
} from "../src/lib/mail/lists.js";
import type { ContactEntry, MailAddress, MailKeypair } from "../src/lib/mail/types.js";

const ALICE = "alice@computers.edu" as MailAddress;
const BOB = "bob@computers.edu" as MailAddress;
const CAROL = "carol@computers.edu" as MailAddress;
const DAVE = "dave@computers.edu" as MailAddress;

function staffStore(members: MailAddress[] = [ALICE, BOB, CAROL]): MailListStore {
  return new MailListStore([
    {
      address: "staff@computers.edu",
      name: "Staff",
      domain: "computers.edu",
      members,
      owner: ALICE,
      updatedAt: 1,
    },
  ]);
}

function draftWith(over: Partial<MailDraft>): MailDraft {
  return {
    ...newDraft(ALICE),
    subject: "Hello",
    body: "Body text.",
    ...over,
  };
}

// --- (a) planMailSend -------------------------------------------------------

test("hunt10 mail: a list in To expands to its members at send, sender excluded, draftId kept", () => {
  const draft = draftWith({ to: ["staff@computers.edu", DAVE] });
  const plan = planMailSend(draft, staffStore());
  assert.equal(plan.kind, "expanded");
  assert.deepEqual(plan.draft.to, [BOB, CAROL, DAVE]);
  assert.equal(plan.draft.draftId, draft.draftId);
  assert.equal(plan.recipientCount, 3);
  assert.deepEqual(plan.recipients, [BOB, CAROL, DAVE]);
  assert.equal(plan.expansions.length, 1);
  assert.deepEqual(plan.expansions[0]?.members, [BOB, CAROL]);
  // Honest preview copy: who it will go to, before sending.
  assert.match(plan.previewCopy ?? "", /staff@computers\.edu is a mailing list/);
  assert.match(plan.previewCopy ?? "", /go to 2 people: bob@computers\.edu, carol@computers\.edu/);
  assert.match(plan.previewCopy ?? "", /In total this message will go to 3 people/);
});

test("hunt10 mail: CC/BCC lists expand in their own field; cross-field duplicates get one copy", () => {
  const store = new MailListStore([
    { address: "staff@computers.edu", name: "Staff", domain: "computers.edu", members: [BOB, CAROL], owner: ALICE, updatedAt: 1 },
    { address: "team@computers.edu", name: "Team", domain: "computers.edu", members: [CAROL, DAVE], owner: ALICE, updatedAt: 1 },
  ]);
  const plan = planMailSend(
    draftWith({ to: ["staff@computers.edu"], cc: [BOB], bcc: ["team@computers.edu"] }),
    store,
  );
  assert.equal(plan.kind, "expanded");
  assert.deepEqual(plan.draft.to, [BOB, CAROL]);
  // Bob is already in To via the list — no second copy in CC.
  assert.deepEqual(plan.draft.cc, []);
  // The BCC list stays BCC (members hidden), Carol not duplicated.
  assert.deepEqual(plan.draft.bcc, [DAVE]);
  assert.equal(plan.recipientCount, 3);
});

test("hunt10 mail: non-list recipients are unchanged (direct plan, same draft, no preview)", () => {
  const draft = draftWith({ to: [BOB], cc: [CAROL], bcc: [DAVE] });
  const plan = planMailSend(draft, staffStore());
  assert.equal(plan.kind, "direct");
  assert.equal(plan.draft, draft);
  assert.deepEqual(plan.recipients, [BOB, CAROL, DAVE]);
  assert.equal(plan.previewCopy, null);
  assert.deepEqual(plan.expansions, []);
});

test("hunt10 mail: an unknown list address refuses plainly and keeps the draft as written", () => {
  const draft = draftWith({ to: ["all@computers.edu"] });
  const plan = planMailSend(draft, staffStore());
  assert.equal(plan.kind, "unknown-lists");
  assert.equal(plan.draft, draft);
  assert.deepEqual(plan.unknownLists, ["all@computers.edu"]);
  assert.match(plan.previewCopy ?? "", /could not find a mailing list called all@computers\.edu/);
  assert.match(plan.previewCopy ?? "", /will not send/);
  // Friendly copy: no raw exception shape reaches the status line.
  assert.doesNotMatch(plan.previewCopy ?? "", /Error:|Failed to fetch|undefined/);
  assert.equal(
    friendlyErrorMessage(new Error("TypeError: Failed to fetch"), "mail delivery"),
    "Couldn't reach mail delivery — check your connection and try again.",
  );
});

test("hunt10 mail: expanded count at the threshold chooses the large-list path; below it does not", () => {
  const members = (n: number): MailAddress[] =>
    Array.from({ length: n }, (_, i) => `user${i}@computers.edu` as MailAddress);
  const large = planMailSend(draftWith({ to: ["staff@computers.edu"] }), staffStore(members(50)));
  assert.equal(large.kind, "large");
  assert.equal(large.recipientCount, 50);
  assert.match(large.previewCopy ?? "", /stored once in your public mail-outbox repo/);
  assert.match(large.previewCopy ?? "", /small pointer/);
  assert.match(large.previewCopy ?? "", /and 40 more/);
  const small = planMailSend(draftWith({ to: ["staff@computers.edu"] }), staffStore(members(49)));
  assert.equal(small.kind, "expanded");
  assert.doesNotMatch(small.previewCopy ?? "", /mail-outbox/);
});

test("hunt10 mail: loadMailListStore reads mail_lists from the site repo, own-domain only", async () => {
  const urls = mailListsUrls("gh:alice/arknetz-site-computers-edu");
  assert.ok(urls);
  assert.match(urls.zstUrl, /mail_lists\.json\.zst$/);
  const listsDoc = {
    lists: [
      { address: "staff@computers.edu", name: "Staff", domain: "computers.edu", members: [BOB], owner: ALICE, updatedAt: 1 },
      // A site repo must not define another domain's list.
      { address: "staff@other.edu", name: "Hijack", domain: "other.edu", members: [DAVE], owner: ALICE, updatedAt: 1 },
    ],
  };
  const store = await loadMailListStore(
    ["computers.edu", "unregistered.edu"],
    async (domain) => {
      if (domain === "computers.edu") return "gh:alice/arknetz-site-computers-edu";
      throw new Error("domain not registered");
    },
    {
      fetchBytes: async (url) => (url === urls.zstUrl ? compressJson(listsDoc) : null),
      fetchText: async () => null,
    },
  );
  assert.equal(store.size, 1);
  assert.deepEqual(store.expand("staff@computers.edu"), [BOB]);
  assert.equal(store.has("staff@other.edu"), false);

  // Plain mail_lists.json fallback when there is no .zst.
  const plain = await loadMailListStore(
    ["computers.edu"],
    async () => "gh:alice/arknetz-site-computers-edu",
    {
      fetchBytes: async () => null,
      fetchText: async (url) => (url === urls.plainUrl ? JSON.stringify(listsDoc) : null),
    },
  );
  assert.equal(plain.size, 1);
});

test("hunt10 mail: large-list send end to end — seal once, store payload once, pointer per inbox, recipient unwraps", async () => {
  const sender = await generateMailKeypair(ALICE);
  const users: MailKeypair[] = [];
  for (let i = 0; i < 50; i++) {
    users.push(await generateMailKeypair(`user${i}@computers.edu`));
  }
  const contacts = new Map<string, ContactEntry>(
    users.map((u) => [
      u.address,
      { address: u.address, publicKeyJwk: u.publicKeyJwk, githubUser: `user${users.indexOf(u)}dev`, updatedAt: 1 },
    ]),
  );
  const plan = planMailSend(
    draftWith({ to: ["staff@computers.edu"], subject: "Announcement" }),
    staffStore(users.map((u) => u.address)),
  );
  assert.equal(plan.kind, "large");
  const envelope = await buildMailFromDraft(plan.draft, sender, async (a) => contacts.get(a));
  assert.equal(envelope.wrappedKeys.length, 50);
  const outbox = await buildLargeListOutbox(
    envelope,
    outboxPayloadRef("alicedev", envelope.messageId),
    plan.recipients,
  );

  const calls: Array<{ method: string; url: string; body: string }> = [];
  let nextIssue = 1;
  const apiFetch: GithubApiFetch = async (url, init) => {
    calls.push({ method: init.method, url, body: init.body ?? "" });
    const isIssue = url.includes("/protocol-inbox/issues");
    return {
      status: isIssue ? 201 : 200,
      json: async () => (isIssue ? { number: nextIssue++ } : {}),
      text: async () => JSON.stringify(isIssue ? { number: nextIssue - 1 } : {}),
    };
  };
  const delivery = new MailDelivery(apiFetch);
  const issueNumbers = await delivery.deliverLargeList(
    outbox,
    (a) => contacts.get(a)?.githubUser,
    "TOKEN-1",
    createGithubOutboxPayloadStore(apiFetch, "alicedev", "TOKEN-1"),
  );
  assert.equal(issueNumbers.length, 50);
  // Payload stored exactly once, in the sender's mail-outbox repo.
  const puts = calls.filter((c) => c.method === "PUT");
  assert.equal(puts.length, 1);
  assert.match(puts[0]?.url ?? "", /repos\/alicedev\/mail-outbox\/contents\/outbox\//);
  const stored = JSON.parse(
    Buffer.from(JSON.parse(puts[0]?.body ?? "{}").content, "base64").toString("utf8"),
  ) as { messageId: string };
  assert.equal(stored.messageId, envelope.messageId);
  // One pointer Issue per recipient, never the ciphertext.
  const issues = calls.filter((c) => c.url.includes("/protocol-inbox/issues"));
  assert.equal(issues.length, 50);
  const firstPointer = parsePointerIssueBody(JSON.parse(issues[0]?.body ?? "{}").body);
  assert.ok(firstPointer);
  assert.equal(outboxPayloadUrl(firstPointer.pointer.payloadRef),
    `https://raw.githubusercontent.com/alicedev/mail-outbox/main/outbox/${envelope.messageId}.json`);
  // The recipient unwraps the pointer back to the sealed envelope.
  const unwrapped = await envelopeFromPointerDelivery(
    firstPointer,
    outbox.payloadJson,
    firstPointer.recipient,
  );
  assert.equal(unwrapped.messageId, envelope.messageId);
  await assert.rejects(
    () => envelopeFromPointerDelivery(firstPointer, outbox.payloadJson, BOB),
    /not addressed to/,
  );
  await assert.rejects(
    () => envelopeFromPointerDelivery(firstPointer, outbox.payloadJson.replace("a", "b"), firstPointer.recipient),
    /mismatch/,
  );
});

test("hunt10 mail: outbox payload store creates the repo on first use and rewrites on retry", async () => {
  const sequence: Array<{ method: string; url: string }> = [];
  let putCount = 0;
  const apiFetch: GithubApiFetch = async (url, init) => {
    sequence.push({ method: init.method, url });
    let status = 200;
    let payload: unknown = {};
    if (init.method === "PUT") {
      putCount++;
      status = putCount === 1 ? 404 : putCount === 2 ? 201 : 422;
      if (status === 422) payload = { message: "sha required" };
    } else if (init.method === "POST") {
      status = 201;
    } else if (init.method === "GET") {
      payload = { sha: "abc123" };
    }
    return { status, json: async () => payload, text: async () => JSON.stringify(payload) };
  };
  const store = createGithubOutboxPayloadStore(apiFetch, "alicedev", "TOKEN-1");
  await store.store("gh:alicedev/mail-outbox#msg-1", "{\"sealed\":true}");
  assert.deepEqual(
    sequence.map((c) => c.method),
    ["PUT", "POST", "PUT"],
  );
  assert.match(sequence[1]?.url ?? "", /\/user\/repos$/);
  // Retry: file exists (422) → GET sha → PUT with sha.
  sequence.length = 0;
  putCount = 2; // next PUT is the 422
  let retryPuts = 0;
  const retryFetch: GithubApiFetch = async (url, init) => {
    sequence.push({ method: init.method, url });
    if (init.method === "PUT") {
      retryPuts++;
      const status = retryPuts === 1 ? 422 : 200;
      return { status, json: async () => ({}), text: async () => "{}" };
    }
    return { status: 200, json: async () => ({ sha: "abc123" }), text: async () => "{\"sha\":\"abc123\"}" };
  };
  await createGithubOutboxPayloadStore(retryFetch, "alicedev", "TOKEN-1").store(
    "gh:alicedev/mail-outbox#msg-1",
    "{\"sealed\":true}",
  );
  assert.deepEqual(sequence.map((c) => c.method), ["PUT", "GET", "PUT"]);
  // Never another user's outbox, never an empty token.
  await assert.rejects(
    () => store.store("gh:someoneelse/mail-outbox#msg-1", "{}"),
    /your own mail-outbox repo/,
  );
  await assert.rejects(
    () => createGithubOutboxPayloadStore(apiFetch, "alicedev", "").store("gh:alicedev/mail-outbox#m", "{}"),
    /your own GitHub token/,
  );
});

test("hunt10 mail: compose panel shows the recipients preview note and list copy", async () => {
  const throwingFetch = (() => {
    throw new Error("no network in tests");
  }) as unknown as typeof fetch;
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  state.mailKeypair = await app.newMailKeypair(ALICE);
  state.mailAddress = ALICE;
  const html = await renderPanelHtml(app, "mail", state, {
    getCurrentDoc: (): SiteDocument => JSON.parse(JSON.stringify(DEMO_SITE)) as SiteDocument,
    showReader: () => {},
    showEditor: () => {},
    fetchFn: throwingFetch,
  });
  assert.match(html, /an-mail-recipients-note/);
  assert.match(html, /mailing list address \(like staff@computers\.edu\) expands to its members/);
  assert.match(html, /who it will go to is shown above before you send/);
});

// --- (b) site-doc Wayback failover ------------------------------------------

const SITE_DOMAIN = "gone-site.edu";
const SITE_DOC = {
  domain: SITE_DOMAIN,
  title: "Gone Site",
  blocks: [{ type: "p", text: "archived hello" }],
};

async function siteEntry(): Promise<RegistryEntry> {
  return {
    domain: SITE_DOMAIN,
    backend: "gh:alice/arknetz-site-gone-site-edu",
    shard: await shardForDomain(SITE_DOMAIN),
    owner: "alice",
  };
}

/** Resolver whose registry shard resolves, with mocked live site
 *  fetches and a mocked Wayback CDX. `archived` maps a site URL to the
 *  snapshot timestamp the CDX returns for it. */
async function buildSiteResolver(opts: {
  liveSite: "ok" | "gone";
  archived?: Record<string, string>;
  archivedSiteDoc?: unknown;
  waybackThrows?: boolean;
}): Promise<{ resolver: RegistryResolver; cdxTargets: string[] }> {
  const entry = await siteEntry();
  const shardZst = await registryShardZstUrl(SITE_DOMAIN);
  const zstUrl = siteZstUrl(entry);
  const plainUrl = siteRawUrl(entry);
  const archived = opts.archived ?? {};
  const cdxTargets: string[] = [];
  const header = ["timestamp", "original", "statuscode", "mimetype", "digest"];
  const waybackFetch: NetworkFetch = async (url) => {
    if (opts.waybackThrows) throw new Error("Wayback must not be consulted for a live site");
    if (url.startsWith(WAYBACK_CDX_BASE)) {
      const target = new URL(url).searchParams.get("url") ?? "";
      cdxTargets.push(target);
      const ts = archived[target];
      const rows = ts ? [header, [ts, target, "200", "application/json", "abc"]] : [header];
      return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(rows) };
    }
    if (url.includes("id_/")) {
      // Snapshot body as text (the .zst bytes are re-fetched as bytes).
      return {
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify(opts.archivedSiteDoc ?? SITE_DOC),
      };
    }
    throw new Error(`unexpected Wayback fetch: ${url}`);
  };
  const bytesMap: Record<string, Uint8Array> = {
    [shardZst]: await compressJson({ [SITE_DOMAIN]: entry }),
  };
  if (opts.liveSite === "ok") bytesMap[zstUrl] = await compressJson(SITE_DOC);
  for (const [target, ts] of Object.entries(archived)) {
    if (target.endsWith(".zst")) {
      bytesMap[waybackIdUrlFor({ timestamp: ts, original: target })] =
        await compressJson(opts.archivedSiteDoc ?? SITE_DOC);
    }
  }
  const fetcher = new CachedFetcher(
    createMemoryCacheStore(),
    async (url) => ({
      status: 404,
      headers: { get: () => null },
      text: async () => "gone",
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
  void plainUrl;
  return { resolver: new RegistryResolver(fetcher, { waybackFetch }), cdxTargets };
}

test("hunt10 wayback: live site repo gone → archived site doc served and labelled", async () => {
  const entry = await siteEntry();
  const { resolver, cdxTargets } = await buildSiteResolver({
    liveSite: "gone",
    archived: { [siteZstUrl(entry)]: "20261120120000" },
  });
  const loaded = await resolver.loadSiteDetailed(SITE_DOMAIN);
  assert.equal(loaded.site.title, "Gone Site");
  assert.equal(loaded.viaKind, "root"); // the registration itself is live
  assert.equal(loaded.siteSnapshot?.timestamp, "20261120120000");
  assert.match(loaded.siteSnapshot?.displayDate ?? "", /2026-11-20 12:00 UTC/);
  assert.ok(cdxTargets.includes(siteZstUrl(entry)));
  // Plain loadSite serves the archived doc too.
  assert.equal((await resolver.loadSite(SITE_DOMAIN)).title, "Gone Site");
});

test("hunt10 wayback: plain archived site.json is used when the .zst has no snapshot", async () => {
  const entry = await siteEntry();
  const { resolver } = await buildSiteResolver({
    liveSite: "gone",
    archived: { [siteRawUrl(entry)]: "20261115090000" },
  });
  const loaded = await resolver.loadSiteDetailed(SITE_DOMAIN);
  assert.equal(loaded.site.title, "Gone Site");
  assert.equal(loaded.siteSnapshot?.timestamp, "20261115090000");
});

test("hunt10 wayback: a live site never touches the archive", async () => {
  const { resolver, cdxTargets } = await buildSiteResolver({
    liveSite: "ok",
    waybackThrows: true,
  });
  const loaded = await resolver.loadSiteDetailed(SITE_DOMAIN);
  assert.equal(loaded.site.title, "Gone Site");
  assert.equal(loaded.siteSnapshot, undefined);
  assert.deepEqual(cdxTargets, []);
});

test("hunt10 wayback: live and archive both failing is an honest plain outcome", async () => {
  const { resolver } = await buildSiteResolver({ liveSite: "gone", archived: {} });
  const err = (await resolver.loadSite(SITE_DOMAIN).catch((e: Error) => e)) as Error;
  assert.match(err.message, /Could not load gone-site\.edu/);
  assert.match(err.message, /no archived copy is available either/);
  assert.doesNotMatch(err.message, /HTTP 404|Failed to fetch|Error:/);
  assert.equal(friendlyErrorMessage(err, "that site"), err.message);
});

test("hunt10 wayback: an archived doc for a different domain is not served", async () => {
  const entry = await siteEntry();
  const { resolver } = await buildSiteResolver({
    liveSite: "gone",
    archived: { [siteZstUrl(entry)]: "20261120120000" },
    archivedSiteDoc: { domain: "someone-else.edu", title: "Wrong Site", blocks: [] },
  });
  await assert.rejects(() => resolver.loadSite(SITE_DOMAIN), /no archived copy/);
});

// --- (c) readWithMirrors -----------------------------------------------------

test("hunt10 mirrors: all mirrors failing throws plain copy with attempts attached, no raw error", async () => {
  const fetchFn: NetworkFetch = async () => ({
    status: 503,
    headers: { get: () => null },
    text: async () => "down",
  });
  const err = await readWithMirrors(
    ["gh:alice/site/site.json.zst", "gl:alice/site/site.json.zst"],
    fetchFn,
  ).catch((e: unknown) => e);
  assert.ok(err instanceof MirrorReadError);
  assert.match(err.message, /Could not load gh:alice\/site\/site\.json\.zst from any of its 2 mirrors/);
  assert.doesNotMatch(err.message, /HTTP 503|Error:/);
  assert.equal(err.attempts.length, 2);
  // Diagnostics retained for the (friendly-routing) mirror view.
  assert.match(err.attempts[0]?.error ?? "", /HTTP 503/);
  assert.equal(friendlyErrorMessage(err, "that mirror"), err.message);
});
