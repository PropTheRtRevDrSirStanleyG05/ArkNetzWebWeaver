// Tests: panel mount layer — every registered panel renders real content
// from the live app services, with no network. DOM wiring (mountPanels /
// wirePanel) is exercised in the browser; here we cover the renderers.
import test from "node:test";
import assert from "node:assert/strict";
import { APP_PANELS, createArkNetzApp, panelVisibleForLogin, visiblePanelsForLogin } from "../src/lib/app.js";
import { MASTER_GITHUB_USER } from "../src/lib/config.js";
import { createPanelState, renderPanelHtml } from "../src/lib/panels.js";
import { recordAcceptance } from "../src/lib/network/tos.js";
import { DEMO_SITE } from "../src/lib/sample.js";
import type { SiteDocument } from "../src/lib/types.js";

const throwingFetch = (() => {
  throw new Error("no network in tests");
}) as unknown as typeof fetch;

const opts = {
  getCurrentDoc: (): SiteDocument => JSON.parse(JSON.stringify(DEMO_SITE)) as SiteDocument,
  showReader: () => {},
  showEditor: () => {},
  fetchFn: throwingFetch,
};

test("panels: all 16 registered panels render a titled section", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  for (const panel of APP_PANELS) {
    const html = await renderPanelHtml(app, panel.id, state, opts);
    assert.match(html, new RegExp(panel.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), panel.id);
    assert.ok(html.length > panel.title.length + 20, panel.id);
  }
});

test("panels: unknown panel id renders an honest note, not a crash", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const html = await renderPanelHtml(app, "no-such-panel", createPanelState(), opts);
  assert.match(html, /Unknown panel/);
});

test("panels: mail without a keypair shows the keypair step, not a fake inbox", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const html = await renderPanelHtml(app, "mail", createPanelState(), opts);
  assert.match(html, /Create my mail keypair/);
  assert.doesNotMatch(html, /Your inbox is empty/);
});

test("panels: mail with a generated keypair shows the real (empty) inbox + compose", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  state.mailKeypair = await app.newMailKeypair("alice@computers.edu");
  state.mailAddress = "alice@computers.edu";
  const html = await renderPanelHtml(app, "mail", state, opts);
  assert.match(html, /alice@computers\.edu/);
  assert.match(html, /Compose/);
  // Phase 2: the old "sending stays disabled" copy is gone — compose has
  // a real Send button and the note describes P2P-first delivery with the
  // GitHub inbox as fallback; drafts still save locally.
  assert.match(html, /an-mail-send-btn/);
  assert.match(html, /straight to the recipient when they are an online peer/);
  assert.match(html, /draft saved locally/);
});

test("panels: drive shows the honest limits and the backend picker", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const html = await renderPanelHtml(app, "drive", createPanelState(), opts);
  assert.match(html, /What ArkDrive is/);
  assert.match(html, /no public share links/i);
  assert.match(html, /Open a vault/);
});

test("panels: drive shows the drop zone once a vault is open, not before", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const closed = await renderPanelHtml(app, "drive", createPanelState(), opts);
  assert.doesNotMatch(closed, /an-drive-dropzone/);
  const state = createPanelState();
  state.vault = { listFolder: async () => [] } as never;
  state.vaultFiles = [];
  const open = await renderPanelHtml(app, "drive", state, opts);
  assert.match(open, /an-drive-dropzone/);
  assert.match(open, /Drag files or folders here/);
});

test("panels: search shows the local index count; comments say guests cannot post", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  const search = await renderPanelHtml(app, "search", state, opts);
  assert.match(search, /0 metadata cards indexed locally/);
  const comments = await renderPanelHtml(app, "comments", state, opts);
  assert.match(comments, /Guests can comment: no/);
});

test("panels: offline offers a real save button; domains lists the claim steps", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  const offline = await renderPanelHtml(app, "offline", state, opts);
  assert.match(offline, /Save the current site offline/);
  assert.match(offline, /Open an offline bundle/);
  const domains = await renderPanelHtml(app, "domains", state, opts);
  assert.match(domains, /Pick a domain/);
  assert.match(domains, /no account-age minimum/);
  // Hunt 7: the sub-delegation screen is built now — the hunt-6
  // "no in-app screen for it yet" copy is gone, replaced by the
  // real add form + registrar-scope note.
  assert.doesNotMatch(domains, /no in-app screen for it yet/);
  assert.match(domains, /Delegate subdomain/);
  assert.match(domains, /sub_moderation/);
  assert.match(domains, /No sub-delegations yet/);
});

// Hunt 7: the pooled multi-account view renders in the Drive panel
// once vaults are open — totals + per-account groups — and says
// plainly that nothing is pooled yet when no vault is open.
test("panels: drive pooled view lists the signed-in accounts' vaults; empty before any vault opens", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const closed = await renderPanelHtml(app, "drive", createPanelState(), opts);
  assert.match(closed, /Pooled drive/);
  assert.match(closed, /No vaults pooled yet/);
  const state = createPanelState();
  const usage = (kind: "gh" | "gl", repo: string, accountId: string, usedBytes: number, quotaBytes: number, fileCount: number) => ({
    backend: { kind, uri: `${kind}:${repo}`, repo, accountId },
    fileCount,
    folderCount: 0,
    blobCount: 0,
    usedBytes,
    quotaBytes,
    usedRatio: usedBytes / quotaBytes,
  });
  state.pooledVaults = [
    {
      manager: { usage: async () => usage("gh", "alice/gh-vault", "alice", 100, 5 * 1024 ** 3, 2) },
      backend: { kind: "gh", uri: "gh:alice/gh-vault", repo: "alice/gh-vault", accountId: "alice" },
      accountId: "alice",
    },
    {
      manager: { usage: async () => usage("gl", "bob/gl-vault", "bob", 200, 10 * 1024 ** 3, 1) },
      backend: { kind: "gl", uri: "gl:bob/gl-vault", repo: "bob/gl-vault", accountId: "bob" },
      accountId: "bob",
    },
  ] as never;
  const open = await renderPanelHtml(app, "drive", state, opts);
  assert.match(open, /Pooled drive/);
  assert.match(open, /2 vaults/);
  assert.match(open, /3 files in total/);
  assert.match(open, /alice/);
  assert.match(open, /bob/);
  assert.match(open, /alice\/gh-vault/);
  assert.match(open, /bob\/gl-vault/);
});

// Hunt 7: the Domains panel's sub-delegation screen lists staged
// delegations with a Revoke button each, and the add form is gated
// on sign-in (owner only).
test("panels: domains sub-delegation screen lists delegations; add is disabled for guests", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  state.delegations = { "ai.computers.edu": "gh:sarah/ai-blog" };
  state.delegationParent = "computers.edu";
  const guest = await renderPanelHtml(app, "domains", state, opts);
  assert.match(guest, /ai\.computers\.edu/);
  assert.match(guest, /gh:sarah\/ai-blog/);
  assert.match(guest, /Revoke/);
  assert.match(guest, /sign in with GitHub first/);
  const signedIn = await renderPanelHtml(app, "domains", state, {
    ...opts,
    getGithubLogin: () => "alice",
  });
  assert.match(signedIn, /you are signed in as alice/);
  assert.doesNotMatch(signedIn, /sign in with GitHub first/);
});

// Hunt 6: the Offline panel's summary counts media already in the
// cache — with a cached poster the demo site with one image reports
// "1 saved offline", and with no cache it reports 0, as before.
test("panels: offline summary counts cached media; without a cache it packs 0 media", async () => {
  const { MediaCache, createMemoryMediaCacheStore } = await import("../src/lib/viewer/media-cache.js");
  const mediaDoc: SiteDocument = {
    domain: "cinema.orion",
    title: "Indie Cinema",
    blocks: [
      { type: "h1", text: "Welcome" },
      { type: "img", src: "https://archive.org/download/demo-item/poster.webp", alt: "Poster" },
    ],
  };
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const noCache = await renderPanelHtml(app, "offline", createPanelState(), {
    ...opts,
    getCurrentDoc: (): SiteDocument => JSON.parse(JSON.stringify(mediaDoc)) as SiteDocument,
  });
  assert.match(noCache, /0 saved offline/);
  const cache = new MediaCache(createMemoryMediaCacheStore());
  await cache.put("https://archive.org/download/demo-item/poster.webp", new TextEncoder().encode("webp"), "image/webp");
  const cached = await renderPanelHtml(app, "offline", createPanelState(), {
    ...opts,
    getCurrentDoc: (): SiteDocument => JSON.parse(JSON.stringify(mediaDoc)) as SiteDocument,
    mediaCache: cache,
  });
  assert.match(cached, /1 saved offline/);
});

test("panels: domains renders the claim form (terms + claim button) and the exact signed-out refusal for guests", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  const guest = await renderPanelHtml(app, "domains", state, opts);
  assert.match(guest, /an-domain-terms/);
  assert.match(guest, /an-domain-claim-btn/);
  assert.match(guest, /Claim this domain/);
  assert.match(guest, /Sign in with GitHub first to claim a domain/);
  // L6 (fix pass 2): the Terms checkbox sits inline before its label
  // text (flex row), not on a centred line of its own — the panel
  // CSS used to give every input width:100%, which pushed the label
  // text below the box.
  assert.match(guest, /<label class="an-terms-label"><input id="an-domain-terms" type="checkbox">/);
  // Signed in: the refusal note is gone (the claim button stays —
  // the flow itself still refuses loudly without a token).
  const signedIn = await renderPanelHtml(app, "domains", state, {
    ...opts,
    getGithubLogin: () => "alice",
  });
  assert.doesNotMatch(signedIn, /an-domain-signin-note/);
  assert.match(signedIn, /an-domain-claim-btn/);
});

test("panels: moderation hides the admin panel from guests; accounts show the keyring state", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  const mod = await renderPanelHtml(app, "moderation", state, opts);
  assert.match(mod, /only visible to the Root Master/);
  const accounts = await renderPanelHtml(app, "accounts", state, opts);
  assert.match(accounts, /keyring is locked/);
  assert.match(accounts, /PropTheRtRevDrSirStanleyG05/);
});

// Hunt 8: the moderation renderer hardcoded a null login, so the Root
// Master — who sees the nav button — always got the "only visible to
// the Root Master" note. With the master logged in the panel shows the
// admin intro and the honest empty state instead.
test("panels: moderation shows the admin section to the Root Master", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  const master = await renderPanelHtml(app, "moderation", state, {
    ...opts,
    getGithubLogin: () => MASTER_GITHUB_USER,
  });
  assert.match(master, /<h3>Root Master admin<\/h3>/);
  assert.match(master, /You are signed in as the Root Master/);
  assert.match(master, /No domains are registered yet/);
  assert.doesNotMatch(master, /only visible to the Root Master/);
  const nonMaster = await renderPanelHtml(app, "moderation", state, {
    ...opts,
    getGithubLogin: () => "alice",
  });
  assert.match(nonMaster, /only visible to the Root Master/);
  assert.doesNotMatch(nonMaster, /<h3>Root Master admin<\/h3>/);
});

// Hunt 5: the Accept button used to record into a fresh memory store
// on every render AND every click, so the acceptance never survived
// a panel switch even within the session. The mount now owns ONE
// store (state.tosStore); recording into it must show the accepted
// state on the next render of the same mount.
test("panels: ToS acceptance survives a panel re-render (shared store)", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  const before = await renderPanelHtml(app, "accounts", state, opts);
  assert.match(before, /an-tos-accept-btn/);
  assert.doesNotMatch(before, /Accepted .* — recorded on this device/);
  await recordAcceptance(state.tosStore, "guest", "first-sign-in");
  const after = await renderPanelHtml(app, "accounts", state, opts);
  assert.doesNotMatch(after, /an-tos-accept-btn/);
  assert.match(after, /Accepted .* — recorded on this device/);
});

test("panels: mail compose exposes CC/BCC; accounts sign-in copy describes the device flow", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  state.mailKeypair = await app.newMailKeypair("alice@computers.edu");
  state.mailAddress = "alice@computers.edu";
  const mail = await renderPanelHtml(app, "mail", state, opts);
  assert.match(mail, /an-mail-cc/);
  assert.match(mail, /an-mail-bcc/);
  const accounts = await renderPanelHtml(app, "accounts", state, opts);
  assert.match(accounts, /device flow/);
  assert.match(accounts, /github\.com\/device/);
  // The old copy described the redirect flow as the sign-in
  // mechanism; device flow has been primary since hunt 4.
  assert.doesNotMatch(accounts, /GitHub sends the app back to arknetz:\/\/oauth\/callback/);
});

test("panels: comments panel names the site being read, not the demo", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  const other: SiteDocument = { ...DEMO_SITE, domain: "cinema.orion", title: "Cinema Orion" };
  const html = await renderPanelHtml(app, "comments", state, {
    ...opts,
    getCurrentDoc: () => JSON.parse(JSON.stringify(other)) as SiteDocument,
  });
  assert.match(html, /cinema\.orion/);
  assert.doesNotMatch(html, /welcome\.arknetz/);
});

test("panels: wayback and streaming render their honest empty states", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  const wayback = await renderPanelHtml(app, "wayback", state, opts);
  assert.match(wayback, /Wayback Machine/);
  assert.match(wayback, /Look up snapshots/);
  const streaming = await renderPanelHtml(app, "streaming", state, opts);
  assert.match(streaming, /Continue watching/);
  assert.match(streaming, /My List/);
});

// P5: the Moderation nav button is hidden unless the active account is
// the Root Master — guests used to see it and land on a note saying it
// was "only visible to the Root Master". The panel renderer itself
// still says so when called directly (honest empty state, covered
// above); only the nav button is gated.
test("panels: moderation nav button hidden for guests and non-masters, shown for the Root Master", () => {
  const moderation = APP_PANELS.find((p) => p.id === "moderation")!;
  assert.equal(panelVisibleForLogin(moderation, null), false);
  assert.equal(panelVisibleForLogin(moderation, "alice"), false);
  assert.equal(panelVisibleForLogin(moderation, MASTER_GITHUB_USER), true);
  assert.equal(MASTER_GITHUB_USER, "PropTheRtRevDrSirStanleyG05");
  const guestVisible = visiblePanelsForLogin(APP_PANELS, null);
  assert.equal(guestVisible.length, 16);
  assert.equal(guestVisible.some((p) => p.id === "moderation"), false);
  const masterVisible = visiblePanelsForLogin(APP_PANELS, MASTER_GITHUB_USER);
  assert.equal(masterVisible.length, 17);
  assert.equal(masterVisible.some((p) => p.id === "moderation"), true);
  // Every other panel stays visible to guests — guest browsing is the
  // default and hiding moderation must not hide anything else.
  for (const panel of APP_PANELS) {
    if (panel.id !== "moderation") assert.equal(panelVisibleForLogin(panel, null), true, panel.id);
  }
});

// Integration pass: the Stats + Backends panels are wired into
// renderPanelHtml(). With no accessors they render their honest empty
// states; with accessors they render the supplied stats / linked
// accounts — and render + wire read the same source (the shared
// statsDeps/backendsDeps helpers), so these render assertions pin the
// render half of that contract.
test("panels: stats renders honest empty states with no accessors, real counts with them", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  const empty = await renderPanelHtml(app, "stats", state, opts);
  assert.match(empty, /Stats/);
  assert.match(empty, /No views recorded yet/);
  assert.match(empty, /Turn on the Public View Counter/);
  assert.match(empty, /Strict Offline/);

  const withStats = await renderPanelHtml(app, "stats", state, {
    ...opts,
    getSiteStats: () => ({
      v: 1 as const,
      domain: "welcome.arknetz",
      updated: Date.now(),
      views: { index: 12, about: 3 },
      totalViews: 15,
      comments: 2,
    }),
    getTelemetrySettings: () => ({ strictOffline: false, publicViewCounter: true, allowIaPlayCounts: true }),
  });
  assert.match(withStats, /15 views/);
  assert.match(withStats, /index — 12 views/);
  assert.match(withStats, /Turn off the Public View Counter/);
});

test("panels: backends renders every backend unlinked with no accessors, linked with them", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const state = createPanelState();
  const empty = await renderPanelHtml(app, "backends", state, opts);
  assert.match(empty, /Backends/);
  assert.match(empty, /Not linked/);
  assert.match(empty, /No site has loaded through mirrors yet/);
  assert.match(empty, /ToS-aware routing/);

  const linked = await renderPanelHtml(app, "backends", state, {
    ...opts,
    getProjectFlags: () => ({ isOpenDataset: true }),
    getLinkedBackends: () => ({ gh: "alice (GitHub)", ia: "alice@archive.org" }),
    getLastMirrorAttempts: () => [],
  });
  assert.match(linked, /Linked: alice \(GitHub\)/);
  assert.match(linked, /Linked: alice@archive\.org/);
  // ipfs has no account provider and always shows "Not linked".
  assert.match(linked, /ipfs:/);
});

// M3 + M5 (fix pass 2): switching panels scrolls the panel host
// into view and closes the editor unless the panel IS the builder.
// Hunt 4: the scroll goes BELOW the sticky topbar (scrollBelowTopbar),
// not under it — plain scrollIntoView hid the panel heading behind
// the bar on every switch.
// mountPanels needs a real DOM (it calls the global document and
// HTMLElement.scrollIntoView), so the node suite cannot mount it —
// these assertions pin the wiring in the source, and the headless
// run verifies the behaviour in a real browser.
test("panels: showPanel scrolls the host into view; non-builder nav closes the editor", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../../src/lib/panels.ts", import.meta.url), "utf8");
  assert.match(src, /scrollBelowTopbar\(host\)/, "M3/hunt 4: showPanel scrolls the panel host below the sticky topbar");
  assert.match(src, /showPanel\(active, false\)/, "hunt 4: the mount call does not scroll — a fresh load lands at scrollY 0, not yanked to the panel host");
  const click = src.slice(src.indexOf('btn.addEventListener("click"'));
  assert.match(click, /if \(panel\.id === "builder"\) opts\.showEditor\(\);\s*\n\s*else opts\.showReader\(\);/, "M5: only Builder keeps the editor open — every other panel shows the reader");
});

// Hunt 4 mobile CSS: 44px touch targets, one-row topbar under 400px,
// 20px checkboxes, readable disabled buttons, and code that wraps
// instead of hiding off the right edge on phones.
test("hunt 4: shell CSS carries the mobile fixes", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  assert.match(css, /\.an-topbar button,\.an-tabbar button,\.an-toolbar button,\.an-panel-btn,[\s\S]*?min-height:44px/, "M2: 44px minimum touch targets");
  assert.match(css, /\.an-ed-bar button\{min-width:44px\}/, "M2: block move buttons are 44px wide");
  assert.match(css, /@media \(max-width:400px\)\{[\s\S]*?\.an-topbar\{flex-wrap:nowrap/, "M3: topbar stays one row under 400px");
  assert.match(css, /@media \(max-width:400px\)\{[\s\S]*?#account-pill\{[^}]*white-space:nowrap;overflow:hidden;text-overflow:ellipsis/, "hunt 4 recheck: Guest pill never wraps mid-word at 360px");
  assert.match(css, /\.an-panel-host input\[type="checkbox"\],\.an-editor-sidebar input\[type="checkbox"\]\{width:20px;height:20px/, "L1: 20px checkboxes");
  assert.match(css, /button:disabled\{color:#4b5563;background:#f3f4f6;opacity:1/, "L3: disabled buttons stay readable");
  assert.match(css, /pre\.an-ed-text\{white-space:pre-wrap;overflow-wrap:break-word\}/, "M1: editable code wraps on narrow screens");
});

// L6 (fix pass 2): panel checkboxes never take the full-width input
// rule, and the Terms label is a flex row.
test("panels: panel CSS keeps checkboxes auto-width with the label beside the box", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  assert.match(css, /\.an-panel-host input\[type="checkbox"\]\{width:auto\}/);
  assert.match(css, /\.an-panel-host label\.an-terms-label\{display:flex;gap:\.4rem;align-items:flex-start\}/);
});

// Integration pass: the Wayback panel is wired through wireWaybackPanel
// now — the rendered HTML (input + two buttons + results div) is
// unchanged, so the lookup still has the exact ids it binds to.
test("panels: wayback still renders the exact ids wireWaybackPanel binds to", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const html = await renderPanelHtml(app, "wayback", createPanelState(), opts);
  assert.match(html, /id="an-wayback-url"/);
  assert.match(html, /id="an-wayback-btn"/);
  assert.match(html, /id="an-wayback-save-btn"/);
  assert.match(html, /id="an-wayback-results"/);
});

// ---------------------------------------------------------------------------
// Hunt 6 sweep B: empty states say why + what to do next, never a bare
// "nothing" that looks broken.
// ---------------------------------------------------------------------------

test("hunt 6: search empty states name the cause and the next step", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const html = await renderPanelHtml(app, "search", createPanelState(), opts);
  assert.doesNotMatch(html, /<p>Nothing trending yet\.<\/p>/);
  assert.doesNotMatch(html, /<p>Nothing new yet\.<\/p>/);
  assert.match(html, /trending lists sites with comments or reactions in the last 7 days/);
  assert.match(html, /new sites will appear here once the directory has entries/);
});

test("hunt 6: streaming empty states point at the next action", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const html = await renderPanelHtml(app, "streaming", createPanelState(), opts);
  assert.doesNotMatch(html, /Nothing in progress — resume positions are stored locally in IndexedDB\./);
  assert.doesNotMatch(html, /Your list is empty and private/);
  assert.match(html, /start an episode and it will wait for you here/);
  assert.match(html, /Add a series to keep it here/);
});

test("hunt 6: drive empty state tells the user how to open a vault", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const html = await renderPanelHtml(app, "drive", createPanelState(), opts);
  assert.doesNotMatch(html, /No vault open yet\.<\/div>/);
  assert.match(html, /No vault open yet — enter a repo, passphrase and token above, then tap Open vault\./);
});

// ---------------------------------------------------------------------------
// Hunt 7 (coordinator): Settings jump button + Builder copy fix (Sweep H1/H2).
// ---------------------------------------------------------------------------

test("hunt 7: settings panel offers a button to the sidebar settings it names", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const html = await renderPanelHtml(app, "settings", createPanelState(), opts);
  assert.match(html, /id="an-settings-goto-btn"/);
  assert.match(html, /Show the sidebar settings/);
});

test("hunt 7: builder copy does not point at a button that is in the menu on a phone", async () => {
  const app = createArkNetzApp({ fetchFn: throwingFetch });
  const html = await renderPanelHtml(app, "builder", createPanelState(), opts);
  assert.doesNotMatch(html, /Edit site button above/);
  assert.match(html, /in the menu on a phone, in the toolbar on a desktop/);
});
