// Bug hunt 11 PANELS-B — Moderation / Browse-reader / Builder-editor
// defects. Each test failed before its fix. No network: fetches mocked,
// no real signed-in GitHub action, no live REGISTER.
import test from "node:test";
import assert from "node:assert/strict";
import {
  applyModerationPatches,
  createModerationPatch,
  isRootMaster,
  parseModerationPatch,
  parseSubModerationFile,
  resolveEffectivePatches,
} from "../src/lib/moderation.js";
import { buildAdminPanelViewModel, buildPatchFormViewModel } from "../src/lib/moderation-ui.js";
import { renderBlock, renderSiteDocument } from "../src/lib/renderer.js";
import { pageSlugForAddress, sitePageForPath } from "../src/lib/pages.js";
import {
  documentHasAppBlock,
  insertListItem,
  slashSuggestions,
  validateBlock,
  validateDocument,
} from "../src/lib/blocks.js";
import { EditorState } from "../src/lib/editor.js";
import { publishSite } from "../src/lib/publish.js";
import { panelVisibleForLogin, APP_PANELS } from "../src/lib/app.js";
import { isMasterUser } from "../src/lib/auth.js";
import type { SiteDocument } from "../src/lib/types.js";

const MASTER = "PropTheRtRevDrSirStanleyG05";
const site = (): SiteDocument => ({
  domain: "computers.edu",
  title: "T",
  blocks: [{ id: "b1", type: "p", text: "root secret" }],
  pages: {
    about: {
      domain: "computers.edu",
      title: "About",
      blocks: [
        { id: "b2", type: "p", text: "sub secret" },
        { id: "b3", type: "img", src: "https://archive.org/x.png", alt: "alt secret", caption: "cap secret" },
      ],
    },
  },
});
type PatchInput = Parameters<typeof createModerationPatch>[0];
const masterPatch = (over: Pick<PatchInput, "target" | "action"> & Partial<PatchInput>) =>
  createModerationPatch({ reason: "r", author: MASTER, authorTier: "root-master", createdAt: 1, ...over });

// --- Moderation -------------------------------------------------------

test("moderation replace-text reaches sub-pages, nested blocks, hero subtitle, code/list/table/nav text", () => {
  const doc = site();
  doc.blocks.push(
    { id: "h", type: "hero", title: "hero secret", subtitle: "subtitle secret" },
    { id: "c", type: "cols", columns: [[{ id: "n", type: "p", text: "nested secret" }]] },
    { id: "code", type: "code", text: "code secret" },
    { id: "list", type: "list", listItems: [{ text: "item secret", children: [{ text: "child secret" }] }] },
    { id: "tbl", type: "table", caption: "caption secret", rows: [[{ text: "cell secret" }]] },
    { id: "lnk", type: "link", text: "link secret", href: "arknetz://computers.edu/secret" },
  );
  const { document, changes } = applyModerationPatches(doc, [
    masterPatch({ target: { kind: "domain", domain: "computers.edu" }, action: "replace-text", replacementText: "[redacted]" }),
  ]);
  assert.equal(changes[0]?.status, "applied");
  const json = JSON.stringify(document);
  assert.ok(!json.includes("secret"), json);
  assert.equal(document.pages?.about?.blocks[0]?.text, "[redacted]");
});

test("moderation whole-domain removal clears sub-pages too", () => {
  const { document, removed } = applyModerationPatches(site(), [
    masterPatch({ target: { kind: "domain", domain: "computers.edu" }, action: "remove" }),
  ]);
  assert.equal(removed, true);
  assert.deepEqual(document.pages, {});
  assert.ok(!JSON.stringify(document).includes("sub secret"));
});

test("moderation post remove/replace-media reach sub-page and nested blocks", () => {
  const removed = applyModerationPatches(site(), [
    masterPatch({ target: { kind: "post", domain: "computers.edu", postId: "b2" }, action: "remove" }),
  ]);
  assert.equal(removed.changes[0]?.status, "applied");
  assert.equal(removed.document.pages?.about?.blocks.length, 1);
  const media = applyModerationPatches(site(), [
    masterPatch({
      target: { kind: "post", domain: "computers.edu", postId: "b3" },
      action: "replace-media",
      replacementMedia: "https://archive.org/replacement.png",
    }),
  ]);
  const img = media.document.pages?.about?.blocks[1];
  assert.equal(img?.src, "https://archive.org/replacement.png");
  assert.equal(img?.alt, undefined);
  assert.equal(img?.caption, undefined);
});

test("a lower-tier post patch cannot override a higher-tier domain-wide patch", () => {
  const registrar = createModerationPatch({
    target: { kind: "post", domain: "computers.edu", postId: "b1" },
    action: "replace-text",
    replacementText: "registrar text",
    reason: "r",
    author: "alice",
    authorTier: "parent-registrar",
    createdAt: 2,
  });
  const master = masterPatch({
    target: { kind: "domain", domain: "computers.edu" },
    action: "replace-text",
    replacementText: "[redacted]",
  });
  const { effective, superseded } = resolveEffectivePatches([registrar, master]);
  assert.deepEqual(effective.map((p) => p.id), [master.id]);
  assert.equal(superseded[0]?.patch.id, registrar.id);
  const { document } = applyModerationPatches(site(), [registrar, master]);
  assert.equal(document.blocks[0]?.text, "[redacted]");
  // Non-overlapping fields still both apply (text vs media).
  const media = createModerationPatch({
    target: { kind: "post", domain: "computers.edu", postId: "b3" },
    action: "replace-media",
    replacementMedia: "https://archive.org/r.png",
    reason: "r",
    author: "alice",
    authorTier: "parent-registrar",
    createdAt: 3,
  });
  assert.equal(resolveEffectivePatches([master, media]).effective.length, 2);
});

test("sub-moderation file cannot target a foreign domain", () => {
  assert.throws(
    () =>
      parseSubModerationFile({
        domain: "evil.edu",
        owner: "eve",
        patches: [
          {
            id: "x",
            target: { kind: "domain", domain: "computers.edu" },
            action: "remove",
            reason: "r",
            author: "eve",
            authorTier: "parent-registrar",
            createdAt: 1,
          },
        ],
      }),
    /only moderate their own domain/,
  );
  // Own subdomain is in scope.
  const ok = parseSubModerationFile({
    domain: "computers.edu",
    owner: "alice",
    patches: [
      {
        id: "y",
        target: { kind: "subdomain", domain: "ai.computers.edu" },
        action: "remove",
        reason: "r",
        author: "alice",
        authorTier: "parent-registrar",
        createdAt: 1,
      },
    ],
  });
  assert.equal(ok.patches.length, 1);
});

test("root-master checks are case-insensitive; guest view-models stay hidden", () => {
  assert.equal(isRootMaster(MASTER.toLowerCase()), true);
  assert.equal(isMasterUser(MASTER.toUpperCase()), true);
  const moderation = APP_PANELS.find((p) => p.id === "moderation")!;
  assert.equal(panelVisibleForLogin(moderation, MASTER.toLowerCase()), true);
  assert.equal(panelVisibleForLogin(moderation, null), false);
  assert.equal(buildAdminPanelViewModel(null, [], []).visible, false);
  assert.equal(buildAdminPanelViewModel(MASTER.toLowerCase(), [], []).visible, true);
  assert.equal(buildPatchFormViewModel("alice", "computers.edu").canSubmit, false);
  assert.equal(buildPatchFormViewModel(MASTER, "computers.edu").canSubmit, true);
});

test("moderation patch with a non-finite createdAt is refused", () => {
  assert.throws(
    () =>
      parseModerationPatch({
        target: { kind: "domain", domain: "a.edu" },
        action: "remove",
        reason: "r",
        author: "a",
        authorTier: "post-author",
        createdAt: Number.NaN,
      }),
    /createdAt/,
  );
});

// --- Browse / reader ----------------------------------------------------

test("renderer: crafted theme accent cannot break out of the style block", () => {
  const html = renderSiteDocument({
    domain: "a.edu",
    title: "T",
    theme: { accent: "red}</style><svg onload=alert(1)><style>" },
    blocks: [],
  });
  assert.ok(!html.includes("<svg onload"), html.slice(0, 300));
  const good = renderSiteDocument({ domain: "a.edu", title: "T", theme: { accent: "#0f766e" }, blocks: [] });
  assert.ok(good.includes("#0f766e"));
});

test("renderer: crafted focalPoint cannot inject attributes; values clamp", () => {
  const html = renderBlock({
    type: "img",
    src: "https://archive.org/x.png",
    focalPoint: { x: '0" onerror="alert(1)' as never, y: 250 },
  });
  assert.ok(!html.includes("onerror"), html);
  assert.ok(html.includes("object-position:50% 100%"), html);
});

test("renderer: malformed blocks/documents render placeholders, never throw", () => {
  assert.ok(renderBlock({ type: "cols", columns: ["nope" as never] }).includes("an-cols"));
  assert.ok(renderBlock(null as never).includes("[invalid block]"));
  const html = renderSiteDocument({
    domain: "a.edu",
    title: undefined as never,
    nav: [{ href: "arknetz://a.edu" } as never],
    blocks: undefined as never,
  });
  assert.ok(html.includes("an-title"));
});

test("renderer: app iframe carries a title for assistive tech", () => {
  assert.ok(renderBlock({ type: "app", appSrcdoc: "<p>x</p>" }).includes('title="Embedded app"'));
});

test("pages: prototype slugs fall back to root; query/fragment/escapes resolve", () => {
  const doc = site();
  assert.equal(sitePageForPath(doc, "constructor"), doc);
  assert.equal(sitePageForPath(doc, "__proto__"), doc);
  assert.equal(sitePageForPath(doc, "about").title, "About");
  assert.equal(pageSlugForAddress("arknetz://computers.edu/about?x=1#frag", "computers.edu"), "about");
  assert.equal(pageSlugForAddress("arknetz://computers.edu/my%20page", "computers.edu"), "my page");
  assert.equal(pageSlugForAddress("arknetz://COMPUTERS.EDU/about", "computers.edu"), "about");
});

// --- Builder / editor ---------------------------------------------------

test("validateDocument validates sub-pages and reports malformed containers", () => {
  const problems = validateDocument({
    domain: "a.edu",
    title: "T",
    blocks: [],
    pages: {
      x: { domain: "a.edu", title: "X", blocks: [{ type: "evil" as never }, { type: "app", appSrcdoc: "x".repeat(200_000) }] },
    },
  });
  assert.ok(problems.some((p) => p.includes("pages.x")), problems.join("; "));
  assert.ok(validateBlock({ type: "cards", items: { a: 1 } as never }).some((p) => p.includes("items is not an array")));
  assert.ok(validateBlock({ type: "cols", columns: ["nope" as never] }).some((p) => p.includes("column is not an array")));
});

test("app cap is measured in bytes, not characters", () => {
  assert.ok(validateBlock({ type: "app", appSrcdoc: "é".repeat(100_000) }).length > 0);
});

test("apps.embed gate sees nested, header/footer and sub-page app blocks", async () => {
  const nested: SiteDocument = {
    domain: "a.edu",
    title: "T",
    blocks: [{ id: "c", type: "cols", columns: [[{ type: "app", appSrcdoc: "<p>x</p>" }]] }],
  };
  assert.equal(documentHasAppBlock(nested), true);
  assert.equal(
    documentHasAppBlock({ domain: "a.edu", title: "T", blocks: [], pages: { x: { domain: "a.edu", title: "X", blocks: [{ type: "app", appSrcdoc: "x" }] } } }),
    true,
  );
  const ed = new EditorState(nested);
  const preview = await ed.publishPreview({ name: "editor", flags: ["pages.draft", "pages.publish"] });
  assert.equal(preview.ok, false);
  if (!preview.ok) assert.match(preview.reason, /apps\.embed/);
});

test("addPage writes doc.pages (publishable) and dedupes nav/page on re-add", () => {
  const ed = new EditorState({ domain: "a.edu", title: "T", blocks: [] });
  ed.addPage("about", "About");
  assert.equal(ed.doc.pages?.about?.title, "About");
  assert.equal(sitePageForPath(ed.doc, "about").blocks[0]?.text, "About");
  ed.addPage("/about/", "About us");
  assert.equal(ed.pages.length, 1);
  assert.equal(ed.doc.nav?.filter((n) => n.href.endsWith("/about")).length, 1);
  assert.equal(ed.doc.pages?.about?.title, "About us");
});

test("duplicate block ids are de-duplicated; delete removes one block", () => {
  const ed = new EditorState({
    domain: "a.edu",
    title: "T",
    blocks: [
      { id: "x", type: "p", text: "1" },
      { id: "x", type: "p", text: "2" },
    ],
  });
  assert.notEqual(ed.blocks[0]?.id, ed.blocks[1]?.id);
  assert.equal(ed.deleteBlock(ed.blocks[0]!.id!), true);
  assert.equal(ed.blocks.length, 1);
  assert.equal(ed.blocks[0]?.text, "2");
});

test("slash suggestions: one-letter query matches keywords, not label substrings", () => {
  assert.deepEqual(slashSuggestions("h").map((s) => s.keyword), ["h1", "h2", "h3", "hero"]);
  assert.ok(slashSuggestions("image").some((s) => s.type === "img"));
});

test("insertListItem refuses an out-of-range path instead of appending", () => {
  const block = { type: "list" as const, listItems: [{ text: "a" }] };
  assert.equal(insertListItem(block, [9], "ghost"), false);
  assert.deepEqual(block.listItems.map((i) => i.text), ["a"]);
  assert.equal(insertListItem(block, [0], "b"), true);
});

test("publish: non-JSON GitHub replies refuse plainly instead of throwing", async () => {
  const role = { name: "owner", flags: ["pages.publish", "apps.embed"] as never[] };
  const doc: SiteDocument = { domain: "a.edu", title: "T", blocks: [] };
  const badGet = await publishSite({
    doc,
    role: role as never,
    token: "t",
    owner: "o",
    repo: "r",
    fetchFn: async () => ({ status: 200, json: async () => { throw new SyntaxError("bad"); }, text: async () => "<html>" }),
  });
  assert.equal(badGet.ok, false);
  if (!badGet.ok) assert.match(badGet.reason, /unreadable reply/);
  const badPut = await publishSite({
    doc,
    role: role as never,
    token: "t",
    owner: "o",
    repo: "r",
    fetchFn: async (_url, init) =>
      init.method === "GET"
        ? { status: 404, json: async () => ({}), text: async () => "" }
        : { status: 201, json: async () => { throw new SyntaxError("bad"); }, text: async () => "" },
  });
  assert.equal(badPut.ok, false);
  if (!badPut.ok) assert.match(badPut.reason, /may have succeeded/);
});
