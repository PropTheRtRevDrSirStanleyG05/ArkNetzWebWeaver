// Tests: bug hunt 12 regression — hunt-11 fixes re-verified by the
// hunt-11 targeted files (61/61 at hunt start), plus adjacent corners
// of the same code paths: whitespace-padded mailing-list entries, an
// all-malformed .zst list file blocking the plain fallback, deeply
// nested lists/blocks (stack overflow), double-encoded / backslash
// allowed_paths escapes, malformed site-JSON shapes crashing the
// renderer and validator, moderation leaks via site title/nav and
// app blocks, addPage slugs that never round-trip through the
// reader, mail threading shapes, and null-JSON GitHub publish
// replies. Each defect test failed before its fix.
// ALL network is mocked. No real GitHub / archive.org call is made.
import test from "node:test";
import assert from "node:assert/strict";
import { newDraft, planMailSend, type MailDraft } from "../src/lib/mail/compose.js";
import {
  MailListStore,
  loadMailListStore,
  parseMailingList,
} from "../src/lib/mail/lists.js";
import type { MailAddress } from "../src/lib/mail/types.js";
import { Inbox, createMemoryMailStore, normaliseSubject, replyAllRecipients, threadKeyFor } from "../src/lib/mail/inbox.js";
import type { StoredMail } from "../src/lib/mail/types.js";
import { canEditPath, WRITER_ROLE } from "../src/lib/roles.js";
import { renderBlock, renderSiteDocument } from "../src/lib/renderer.js";
import { documentHasAppBlock, validateBlock, validateDocument } from "../src/lib/blocks.js";
import { applyModerationPatches, createModerationPatch } from "../src/lib/moderation.js";
import { EditorState } from "../src/lib/editor.js";
import { pageSlugForAddress, sitePageForPath } from "../src/lib/pages.js";
import { publishSite } from "../src/lib/publish.js";
import { compressJson } from "../src/lib/zstd.js";
import type { BlockNode, SiteDocument } from "../src/lib/types.js";

const ALICE = "alice@computers.edu" as MailAddress;
const BOB = "bob@computers.edu" as MailAddress;

function list(address: string, members: string[]) {
  return {
    address,
    name: address.split("@")[0] as string,
    domain: address.split("@")[1] as string,
    members: members as MailAddress[],
    owner: ALICE,
    updatedAt: 1,
  };
}
function draftWith(over: Partial<MailDraft>): MailDraft {
  return { ...newDraft(ALICE), subject: "Hello", body: "Body text.", ...over };
}
function doc(blocks: BlockNode[], extra: Partial<SiteDocument> = {}): SiteDocument {
  return { domain: "x.edu", title: "T", blocks, ...extra };
}

// --- mailing lists: adjacent corners ----------------------------------------

test("hunt12 mail: whitespace-padded list address/members are trimmed, not mailed verbatim", () => {
  const parsed = parseMailingList(list(" staff@computers.edu ", [" bob@computers.edu ", "BOB@computers.edu"]));
  assert.equal(parsed.address, "staff@computers.edu");
  assert.deepEqual(parsed.members, [BOB]);
  const store = new MailListStore([list("staff@computers.edu", [" bob@computers.edu "])]);
  const plan = planMailSend(draftWith({ to: ["staff@computers.edu"] }), store);
  assert.deepEqual(plan.draft.to, [BOB]);
});

test("hunt12 mail: a .zst whose every entry is malformed falls back to the plain file", async () => {
  const store = await loadMailListStore(
    ["computers.edu"],
    async () => "gh:alice/arknetz-site-computers-edu",
    {
      fetchBytes: async () => compressJson({ lists: [{ nope: true }, { also: "bad" }] }),
      fetchText: async () => JSON.stringify({ lists: [list("staff@computers.edu", [BOB])] }),
    },
  );
  assert.equal(store.size, 1);
  assert.deepEqual(store.expand("staff@computers.edu"), [BOB]);
});

test("hunt12 mail: a 20000-deep nested list chain expands without stack overflow", () => {
  const lists = [];
  for (let i = 0; i < 20000; i++) {
    lists.push(list(`l${i}@computers.edu`, [i < 19999 ? `l${i + 1}@computers.edu` : BOB]));
  }
  const store = new MailListStore(lists);
  assert.deepEqual(store.expandList("l0@computers.edu" as MailAddress).members, [BOB]);
});

// --- allowed_paths: other escape spellings ----------------------------------

test("hunt12 roles: double-encoded and backslash .. cannot escape allowed_paths", () => {
  assert.equal(canEditPath(WRITER_ROLE, "blog/hello"), true);
  assert.equal(canEditPath(WRITER_ROLE, "blog/%252e%252e/about"), false);
  assert.equal(canEditPath(WRITER_ROLE, "blog/..%5cabout"), false);
  assert.equal(canEditPath(WRITER_ROLE, "blog/%2e%2e%5cabout"), false);
  assert.equal(canEditPath(WRITER_ROLE, "blog\\..\\about"), false);
});

// --- renderer: malformed site JSON shapes -----------------------------------

test("hunt12 renderer: null items and non-string fields render, never throw", () => {
  const bad = [
    { type: "p", text: 123 },
    { type: "nav", items: [null] },
    { type: "docs-sidebar", items: [null] },
    { type: "gallery", items: [null] },
    { type: "list", listItems: [null] },
    { type: "table", rows: [[null]] },
    { type: "p", text: "x", runs: [null] },
    { type: "p", runs: [{ text: 123 }] },
    { type: "p", runs: [{ text: "x", format: { href: 123 } }] },
    { type: "hero", title: {} },
    { type: "img", src: "https://archive.org/a.png", alt: 123 },
    { type: "link", href: 123, text: "x" },
    { type: "code", text: "x", language: 123 },
    { type: "p", text: "x", visibleOn: 123 },
  ] as unknown as BlockNode[];
  for (const b of bad) assert.equal(typeof renderBlock(b), "string");
  const html = renderSiteDocument(doc([], { title: 123 as unknown as string }));
  assert.match(html, /an-title/);
});

test("hunt12 renderer: 5000-deep nested blocks render without stack overflow", () => {
  let b: BlockNode = { type: "p", text: "deep" };
  for (let i = 0; i < 5000; i++) b = { type: "cols", columns: [[b]] };
  assert.equal(typeof renderBlock(b), "string");
  let item: { text: string; children?: unknown[] } = { text: "x" };
  for (let i = 0; i < 5000; i++) item = { text: "x", children: [item] };
  assert.equal(
    typeof renderBlock({ type: "list", listItems: [item] } as unknown as BlockNode),
    "string",
  );
});

// --- moderation: remaining reader-visible leaks ------------------------------

function patch(over: Parameters<typeof createModerationPatch>[0] extends never ? never : Record<string, unknown> = {}) {
  return createModerationPatch({
    target: { kind: "domain", domain: "x.edu" },
    action: "replace-text",
    replacementText: "[redacted]",
    reason: "r",
    author: "alice",
    authorTier: "root-master",
    createdAt: 1,
    ...over,
  } as Parameters<typeof createModerationPatch>[0]);
}

test("hunt12 moderation: domain-wide replace-text also redacts title, nav, sub-page title/nav", () => {
  const d = doc([{ type: "p", text: "secret body", id: "a" }], {
    title: "Secret Title",
    nav: [{ label: "Secret Nav", href: "arknetz://x.edu/secret" }],
    pages: {
      about: {
        domain: "x.edu",
        title: "Secret Sub",
        nav: [{ label: "Secret SubNav", href: "arknetz://x.edu/s" }],
        blocks: [{ type: "p", text: "sub secret" }],
      },
    },
  });
  const out = JSON.stringify(applyModerationPatches(d, [patch()]).document);
  assert.doesNotMatch(out, /Secret|secret/);
});

test("hunt12 moderation: app blocks are redacted by replace-text and replace-media", () => {
  const d = doc([{ type: "app", appSrcdoc: "<p>secret app</p>", id: "app1" }]);
  const byText = applyModerationPatches(d, [
    patch({ target: { kind: "post", domain: "x.edu", postId: "app1" } }),
  ]);
  assert.doesNotMatch(JSON.stringify(byText.document), /secret app/);
  assert.equal(byText.changes[0]?.status, "applied");
  const d2 = doc([{ type: "app", appSrc: "https://archive.org/app.html", id: "app1" }]);
  const byMedia = applyModerationPatches(d2, [
    patch({
      action: "replace-media",
      replacementText: undefined,
      replacementMedia: "https://archive.org/safe.png",
      target: { kind: "post", domain: "x.edu", postId: "app1" },
    }),
  ]);
  assert.doesNotMatch(JSON.stringify(byMedia.document), /app\.html/);
  assert.equal(byMedia.changes[0]?.status, "applied");
});

test("hunt12 moderation: video caption/alt do not leak past replace-text", () => {
  const d = doc([
    { type: "video", src: "https://archive.org/v.mp4", caption: "secret caption", alt: "secret alt", id: "v" } as BlockNode,
  ]);
  const out = JSON.stringify(applyModerationPatches(d, [patch()]).document);
  assert.doesNotMatch(out, /secret/);
});

test("hunt12 moderation: 5000-deep nested blocks redact without stack overflow", () => {
  let b: BlockNode = { type: "p", text: "deep secret", id: "deep" };
  for (let i = 0; i < 5000; i++) b = { type: "cols", columns: [[b]] };
  const r = applyModerationPatches(doc([b]), [patch()]);
  assert.equal(r.changes[0]?.status, "applied");
});

// --- validator: malformed shapes ---------------------------------------------

test("hunt12 validate: null format / non-string href / text / appSrcdoc report, never throw", () => {
  assert.ok(validateBlock({ type: "p", text: "x", runs: [{ text: "x", format: null }] } as unknown as BlockNode).length > 0);
  assert.ok(validateBlock({ type: "p", text: "x", runs: [{ text: "x", format: { href: 123 } }] } as unknown as BlockNode).length > 0);
  assert.ok(validateBlock({ type: "p", text: 123 } as unknown as BlockNode).length > 0);
  assert.ok(validateBlock({ type: "app", appSrcdoc: 123 } as unknown as BlockNode).length > 0);
});

test("hunt12 validate: missing blocks, non-string title/domain, malformed nav are problems", () => {
  assert.ok(validateDocument({ domain: "x.edu", title: "T" } as SiteDocument).length > 0);
  assert.ok(validateDocument({ domain: 123, title: 456, blocks: [] } as unknown as SiteDocument).length > 0);
  assert.ok(
    validateDocument(doc([], { nav: [null, { label: 1, href: "javascript:alert(1)" }] as unknown as SiteDocument["nav"] })).length > 0,
  );
  assert.ok(
    validateDocument(doc([], { pages: { about: { domain: "x.edu", title: "A" } as SiteDocument } })).length > 0,
  );
});

test("hunt12 validate: 5000-deep nesting reports instead of stack overflow; app gate sees deep apps", () => {
  let b: BlockNode = { type: "app", appSrcdoc: "x" };
  for (let i = 0; i < 5000; i++) b = { type: "cols", columns: [[b]] };
  assert.ok(Array.isArray(validateBlock(b)));
  assert.equal(documentHasAppBlock(doc([b])), true);
});

// --- addPage slug round-trip --------------------------------------------------

test("hunt12 addPage: slug with space/query/fragment/dot segments round-trips through the reader", () => {
  for (const slug of ["a b", "about?x=1", "about#frag", "../about", "a//b", "a/./b", "a%20b"]) {
    const ed = new EditorState(doc([]));
    const page = ed.addPage(slug, "Title");
    const href = ed.doc.nav?.[0]?.href ?? "";
    const resolved = pageSlugForAddress(href, "x.edu");
    assert.equal(resolved, page.slug, `${slug} -> href ${href} -> ${resolved}`);
    assert.equal(sitePageForPath(ed.doc, resolved).title, "Title");
  }
  const ed = new EditorState(doc([]));
  const page = ed.addPage("..", "About Us");
  assert.ok(page.slug.length > 0);
  assert.equal(sitePageForPath(ed.doc, pageSlugForAddress(ed.doc.nav?.[0]?.href ?? "", "x.edu")).title, "About Us");
});

// --- mail threading shapes ----------------------------------------------------

test("hunt12 mail threading: leading space, list tag order, NFC subjects thread together", () => {
  assert.equal(normaliseSubject(" Re: Hello"), "hello");
  assert.equal(normaliseSubject("Re: [staff] Hello"), normaliseSubject("[staff] Re: Hello"));
  assert.equal(normaliseSubject("Café"), normaliseSubject("Café"));
});

test("hunt12 mail reply-all: whitespace/case duplicates are removed, addresses trimmed", () => {
  const r = replyAllRecipients(
    {
      from: " Alice@x.edu " as MailAddress,
      to: ["alice@x.edu", "bob@x.edu"] as MailAddress[],
      cc: [" BOB@x.edu "] as MailAddress[],
    } as never,
    "alice@x.edu" as MailAddress,
  );
  assert.deepEqual(r, { to: ["bob@x.edu"], cc: [] });
});

test("hunt12 mail threads: participants deduped case-insensitively; thread key ignores duplicate recipients", async () => {
  const mk = (id: string, from: string, to: string[]): StoredMail =>
    ({
      envelope: { messageId: id, threadId: "t1", from, sentAt: 1 },
      plaintext: { subject: "Hi", from, to, cc: [], threadId: "t1" },
      folder: "inbox",
      unread: false,
      receivedAt: 1,
    }) as unknown as StoredMail;
  const store = createMemoryMailStore();
  await store.put(mk("m1", "Alice@x.edu", ["bob@x.edu"]));
  await store.put(mk("m2", "bob@x.edu", ["alice@x.edu"]));
  const inbox = new Inbox(store, { address: "alice@x.edu", privateKey: {} } as never);
  const threads = await inbox.threads();
  assert.deepEqual([...(threads[0]?.participants ?? [])].sort(), ["Alice@x.edu", "bob@x.edu"]);
  const a = mk("m3", "alice@x.edu", ["bob@x.edu", "bob@x.edu"]);
  const b = mk("m4", "alice@x.edu", ["bob@x.edu"]);
  delete (a.plaintext as { threadId?: string }).threadId;
  delete (b.plaintext as { threadId?: string }).threadId;
  (a.envelope as { threadId?: string }).threadId = undefined;
  (b.envelope as { threadId?: string }).threadId = undefined;
  assert.equal(threadKeyFor(a), threadKeyFor(b));
});

// --- publish: null-JSON GitHub replies ----------------------------------------

test("hunt12 publish: null-JSON GitHub replies refuse plainly instead of raw TypeError", async () => {
  const role = { name: "owner", flags: ["pages.publish", "apps.embed"] } as never;
  const reply = (body: string, status = 200) => async () => ({
    status,
    json: async () => JSON.parse(body) as unknown,
    text: async () => body,
  });
  // GET 200 with JSON null body.
  let r = await publishSite({ doc: doc([]), role, token: "t", owner: "alice", repo: "site", fetchFn: reply("null") as never });
  assert.equal(r.ok, false);
  // GET error status with JSON null body (message extraction).
  r = await publishSite({ doc: doc([]), role, token: "t", owner: "alice", repo: "site", fetchFn: reply("null", 500) as never });
  assert.equal(r.ok, false);
  // GET 404 (create) then PUT 201 with JSON null body.
  let calls = 0;
  const seq = async () => {
    calls += 1;
    return calls === 1
      ? { status: 404, json: async () => ({}), text: async () => "" }
      : { status: 201, json: async () => null, text: async () => "null" };
  };
  r = await publishSite({ doc: doc([]), role, token: "t", owner: "alice", repo: "site", fetchFn: seq as never });
  assert.equal(r.ok, false);
});
