// ArkNetzWebWeaver — two-tier moderation (Phase 4a).
// Thread turns 9, 12: Root Master (Stanley) holds
// `moderation.json.zst` in the central repo and can edit/delete/redact
// any domain, subdomain or post globally — including a content
// override / redaction patch that replaces offending text/media at
// render time. Registrars (domain owners) hold
// `sub_moderation.json.zst` in their own site repo and control their
// subdomains/posts. Resolution order: Root Master → Parent Registrar
// → Post Author. A patch from a lower tier NEVER overrides a higher
// tier.
// Enforcement is GitHub repo write permissions, NOT secrets in the
// app: only the master's GitHub account can write to the central
// moderation repo, so a forced UI cannot bypass GitHub's 403 for
// anyone else. This module only decides what a patch does at render
// time and whether the admin panel is shown; it never grants write
// access by itself.
// This module imports nothing: the master username is hard-coded
// here as a named constant, deliberately, so the moderation decision
// does not depend on any other module. src/lib/config.ts owns the
// canonical MASTER_GITHUB_USER — keep the two in sync.

import type { BlockNode, RegistryEntry, SiteDocument } from "./types.js";
import { validateDomain } from "./domains.js";

/** Root Master GitHub login. Canonical owner: src/lib/config.ts
 *  (MASTER_GITHUB_USER). Duplicated here on purpose — see the header
 *  comment — so moderation.ts imports nothing. */
export const MASTER_GITHUB_USER = "PropTheRtRevDrSirStanleyG05";

/** Is this GitHub login the Root Master? The app only REVEALS the
 *  Master Admin Panel for this login; enforcement is GitHub's 403. */
export function isRootMaster(githubLogin: string | null | undefined): boolean {
  // GitHub logins are case-insensitive (hunt 11: a master signing in
  // with different casing lost the panel, same class as hunt 10's
  // comment-owner case fix).
  return !!githubLogin && githubLogin.toLowerCase() === MASTER_GITHUB_USER.toLowerCase();
}

export type ModerationTier = "root-master" | "parent-registrar" | "post-author";

/** Higher number wins. Root Master (3) beats Parent Registrar (2)
 *  beats Post Author (1). */
export const TIER_RANK: Record<ModerationTier, number> = {
  "post-author": 1,
  "parent-registrar": 2,
  "root-master": 3,
};

export const TIER_LABELS: Record<ModerationTier, string> = {
  "root-master": "Root Master",
  "parent-registrar": "Parent Registrar",
  "post-author": "Post Author",
};

/** Which tier is this login acting at for a domain? The caller
 *  supplies whether the login is the domain's registrar (owner of
 *  the parent domain) or the post's author; the master check is done
 *  here and always wins. */
export function moderationTierFor(
  githubLogin: string | null | undefined,
  opts: { isRegistrar?: boolean; isAuthor?: boolean } = {},
): ModerationTier {
  if (isRootMaster(githubLogin)) return "root-master";
  if (opts.isRegistrar) return "parent-registrar";
  return "post-author";
}

// ---------------------------------------------------------------------------
// ModerationPatch + file shapes
// ---------------------------------------------------------------------------

export type PatchTargetKind = "domain" | "subdomain" | "post";

export type PatchAction = "replace-text" | "replace-media" | "remove";

export interface PatchTarget {
  kind: PatchTargetKind;
  /** The domain or subdomain the patch applies to. */
  domain: string;
  /** For kind "post": the id of the block/post it targets. When
   *  absent on a domain/subdomain patch, the patch applies to the
   *  whole site. */
  postId?: string;
  /** Alias for postId, accepted on input. */
  blockId?: string;
}

export interface ModerationPatch {
  id: string;
  target: PatchTarget;
  action: PatchAction;
  /** Required for "replace-text": the text readers see instead. */
  replacementText?: string;
  /** Required for "replace-media": the IA hotlink readers see instead. */
  replacementMedia?: string;
  /** Plain-English reason, shown to readers where content was changed. */
  reason: string;
  /** GitHub login that issued the patch. */
  author: string;
  authorTier: ModerationTier;
  /** Unix seconds. */
  createdAt: number;
}

export interface ModerationFile {
  version: string;
  updated?: number;
  patches: ModerationPatch[];
}

export interface SubModerationFile {
  version: string;
  /** The domain this file moderates. */
  domain: string;
  owner: string;
  updated?: number;
  patches: ModerationPatch[];
}

/** Build a patch, filling in the tier from the author when it is not
 *  given. Validates: a reason is required; replace-text needs
 *  replacementText; replace-media needs replacementMedia. The id is
 *  derived from author + time + target when not supplied, so two
 *  patches from the same author at different times never collide. */
export function createModerationPatch(input: {
  id?: string;
  target: PatchTarget;
  action: PatchAction;
  replacementText?: string;
  replacementMedia?: string;
  reason: string;
  author: string;
  authorTier?: ModerationTier;
  createdAt?: number;
}): ModerationPatch {
  const author = input.author.trim();
  if (!author) throw new Error("a moderation patch needs an author GitHub login");
  const reason = input.reason.trim();
  if (!reason) throw new Error("a moderation patch needs a reason — readers see it where content was changed");
  if (input.action === "replace-text" && !(input.replacementText ?? "").trim()) {
    throw new Error("a replace-text patch needs replacementText");
  }
  if (input.action === "replace-media" && !(input.replacementMedia ?? "").trim()) {
    throw new Error("a replace-media patch needs replacementMedia");
  }
  const targetDomain = input.target.domain.trim().toLowerCase();
  const v = validateDomain(targetDomain);
  if (!v.valid) throw new Error(`a moderation patch needs a valid target domain: ${v.reason ?? targetDomain}`);
  const createdAt = input.createdAt ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(createdAt) || createdAt < 0) {
    throw new Error("a moderation patch needs a valid createdAt (unix seconds)");
  }
  const authorTier =
    input.authorTier ?? moderationTierFor(author, {});
  const id =
    input.id ??
    `patch-${createdAt}-${author.replace(/[^a-z0-9-]/gi, "").toLowerCase()}-${targetDomain.replace(/\./g, "-")}`;
  return {
    id,
    target: {
      kind: input.target.kind,
      domain: targetDomain,
      postId: input.target.postId ?? input.target.blockId,
    },
    action: input.action,
    replacementText: input.replacementText,
    replacementMedia: input.replacementMedia,
    reason,
    author,
    authorTier,
    createdAt,
  };
}

export function parseModerationPatch(raw: unknown): ModerationPatch {
  if (typeof raw !== "object" || raw === null) throw new Error("moderation patch is not an object");
  const p = raw as Record<string, unknown>;
  const tier = p.authorTier;
  if (tier !== "root-master" && tier !== "parent-registrar" && tier !== "post-author") {
    throw new Error(`moderation patch has an invalid authorTier: ${String(tier)}`);
  }
  const action = p.action;
  if (action !== "replace-text" && action !== "replace-media" && action !== "remove") {
    throw new Error(`moderation patch has an invalid action: ${String(action)}`);
  }
  const target = p.target as Record<string, unknown> | undefined;
  if (!target || typeof target.domain !== "string") {
    throw new Error("moderation patch has no target domain");
  }
  const kind = target.kind;
  if (kind !== "domain" && kind !== "subdomain" && kind !== "post") {
    throw new Error(`moderation patch has an invalid target kind: ${String(kind)}`);
  }
  return createModerationPatch({
    id: typeof p.id === "string" ? p.id : undefined,
    target: {
      kind,
      domain: target.domain,
      postId: typeof target.postId === "string" ? target.postId : undefined,
      blockId: typeof target.blockId === "string" ? target.blockId : undefined,
    },
    action,
    replacementText: typeof p.replacementText === "string" ? p.replacementText : undefined,
    replacementMedia: typeof p.replacementMedia === "string" ? p.replacementMedia : undefined,
    reason: typeof p.reason === "string" ? p.reason : "",
    author: typeof p.author === "string" ? p.author : "",
    authorTier: tier,
    createdAt: typeof p.createdAt === "number" ? p.createdAt : undefined,
  });
}

/** Parse `moderation.json.zst` (decompressed JSON): the Root Master
 *  file. `{ version, patches: [...] }`. */
export function parseModerationFile(raw: unknown): ModerationFile {
  if (typeof raw !== "object" || raw === null) throw new Error("moderation file is not an object");
  const f = raw as Record<string, unknown>;
  if (!Array.isArray(f.patches)) throw new Error("moderation file has no patches array");
  return {
    version: typeof f.version === "string" ? f.version : "0.1.0",
    updated: typeof f.updated === "number" ? f.updated : undefined,
    patches: f.patches.map((p) => parseModerationPatch(p)),
  };
}

/** Parse `sub_moderation.json.zst` (decompressed JSON): a registrar's
 *  file in their own site repo. A sub-moderation file may never carry
 *  a root-master patch — a registrar cannot promote themselves; any
 *  such patch throws instead of being silently downgraded. */
export function parseSubModerationFile(raw: unknown): SubModerationFile {
  if (typeof raw !== "object" || raw === null) throw new Error("sub-moderation file is not an object");
  const f = raw as Record<string, unknown>;
  if (typeof f.domain !== "string" || !validateDomain(f.domain).valid) {
    throw new Error(`sub-moderation file has an invalid domain: ${String(f.domain)}`);
  }
  if (!Array.isArray(f.patches)) throw new Error("sub-moderation file has no patches array");
  const patches = f.patches.map((p) => parseModerationPatch(p));
  const fileDomain = (f.domain as string).toLowerCase();
  for (const patch of patches) {
    // Hunt 11: a registrar file could carry patches aimed at OTHER
    // domains — nothing checked the target against the file's own
    // domain, so a sub_moderation file could redact/remove a
    // victim site wherever it was loaded. Scope it to the file's
    // domain and its subdomains.
    if (patch.target.domain !== fileDomain && !patch.target.domain.endsWith(`.${fileDomain}`)) {
      throw new Error(
        `sub-moderation file for ${f.domain} carries a patch (${patch.id}) targeting ${patch.target.domain} — registrars can only moderate their own domain and its subdomains`,
      );
    }
    if (patch.authorTier === "root-master") {
      throw new Error(
        `sub-moderation file for ${f.domain} carries a root-master patch (${patch.id}) — registrars cannot issue root-master patches`,
      );
    }
  }
  return {
    version: typeof f.version === "string" ? f.version : "0.1.0",
    domain: (f.domain as string).toLowerCase(),
    owner: typeof f.owner === "string" ? f.owner : "",
    updated: typeof f.updated === "number" ? f.updated : undefined,
    patches,
  };
}

// ---------------------------------------------------------------------------
// Resolution order: Root Master → Parent Registrar → Post Author
// ---------------------------------------------------------------------------

/** The field a patch controls, for conflict detection: text, media,
 *  or the whole target (remove). A "remove" patch conflicts with
 *  everything on the same target. */
function patchField(patch: ModerationPatch): "text" | "media" | "whole" {
  if (patch.action === "remove") return "whole";
  return patch.action === "replace-text" ? "text" : "media";
}

/** Do two patches touch overlapping content? Domains overlap when
 *  they are equal or one is the parent of the other (a patch on
 *  computers.edu covers ai.computers.edu); posts overlap when either
 *  patch is domain-wide (no postId) or both name the same post.
 *  Hunt 11: the old exact scope-key check let a registrar's
 *  post-specific patch re-replace text a Root Master domain-wide
 *  patch had already redacted — the lower tier won on that block. */
function patchesOverlap(a: ModerationPatch, b: ModerationPatch): boolean {
  const da = a.target.domain, db = b.target.domain;
  const domainOverlap = da === db || da.endsWith(`.${db}`) || db.endsWith(`.${da}`);
  if (!domainOverlap) return false;
  const pa = a.target.postId ?? "", pb = b.target.postId ?? "";
  return !pa || !pb || pa === pb;
}

export interface ResolvedPatches {
  /** Patches that take effect, highest tier first. */
  effective: ModerationPatch[];
  /** Patches beaten by a higher-tier patch on the same content. */
  superseded: { patch: ModerationPatch; supersededBy: ModerationPatch }[];
}

/** Resolve a mixed pile of patches (root + registrar + author) into
 *  the ones that actually apply. Sort is tier first, then oldest
 *  first within a tier (an older master patch is not re-litigated by
 *  a newer registrar patch). A lower-tier patch on content a
 *  higher-tier patch already covers is superseded, never applied. */
export function resolveEffectivePatches(patches: ModerationPatch[]): ResolvedPatches {
  const sorted = [...patches].sort((a, b) => {
    const tier = TIER_RANK[b.authorTier] - TIER_RANK[a.authorTier];
    if (tier !== 0) return tier;
    return a.createdAt - b.createdAt;
  });
  const effective: ModerationPatch[] = [];
  const superseded: { patch: ModerationPatch; supersededBy: ModerationPatch }[] = [];
  for (const patch of sorted) {
    const field = patchField(patch);
    const blocker = effective.find(
      (e) => patchesOverlap(e, patch) && (patchField(e) === "whole" || field === "whole" || patchField(e) === field),
    );
    if (blocker) {
      superseded.push({ patch, supersededBy: blocker });
      continue;
    }
    effective.push(patch);
  }
  return { effective, superseded };
}

// ---------------------------------------------------------------------------
// Applying patches at render time (pure — never mutates the original)
// ---------------------------------------------------------------------------

export interface ModerationChange {
  patchId: string;
  tier: ModerationTier;
  action: PatchAction;
  targetDomain: string;
  postId?: string;
  /** "applied" | "superseded" | "not-applied" (nothing matched). */
  status: "applied" | "superseded" | "not-applied";
  /** Plain-English description of what changed, for the reader notice. */
  detail: string;
  /** Present when status is not "applied". */
  reason?: string;
}

export interface ModeratedDocument {
  /** The document to render. A deep copy — the input is untouched. */
  document: SiteDocument;
  /** True when a domain/subdomain removal patch applied. */
  removed: boolean;
  changes: ModerationChange[];
}

function cloneDocument(site: SiteDocument): SiteDocument {
  // Hunt 12: JSON.stringify/parse (and structuredClone) overflow
  // the stack on documents nested thousands deep. Iterative
  // deep clone of the JSON-shaped document instead.
  const root: Record<string, unknown> = {};
  const stack: [unknown, Record<string, unknown> | unknown[]][] = [[site, root]];
  while (stack.length > 0) {
    const [src, dst] = stack.pop() as [unknown, Record<string, unknown> | unknown[]];
    const entries: [string, unknown][] = Array.isArray(src)
      ? (src as unknown[]).map((v, i) => [String(i), v] as [string, unknown])
      : Object.entries(src as Record<string, unknown>);
    for (const [key, value] of entries) {
      if (value && typeof value === "object") {
        const child: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
        (dst as Record<string, unknown>)[key] = child;
        stack.push([value, child]);
      } else {
        (dst as Record<string, unknown>)[key] = value;
      }
    }
  }
  return root as unknown as SiteDocument;
}

/** Every document a patch can reach: the root plus its sub-pages.
 *  Hunt 11: patches used to walk header/blocks/footer only, so
 *  sub-page content (doc.pages) survived every redaction — and a
 *  whole-domain removal left the sub-pages fully readable. */
function allDocs(site: SiteDocument): SiteDocument[] {
  const pages = site.pages && typeof site.pages === "object" ? Object.values(site.pages) : [];
  return [site, ...pages.filter((d) => d && typeof d === "object" && Array.isArray(d.blocks))];
}

function sectionsOf(doc: SiteDocument): BlockNode[][] {
  return [doc.header ?? [], doc.blocks ?? [], doc.footer ?? []];
}

/** Visit a block and everything nested in it (items / columns).
 *  Hunt 12: iterative — crafted deep nesting overflowed the stack
 *  during redaction, leaving the content unmoderated. */
function walkBlock(block: BlockNode, fn: (b: BlockNode) => void): void {
  const stack: BlockNode[] = [block];
  while (stack.length > 0) {
    const b = stack.pop() as BlockNode;
    if (!b || typeof b !== "object") continue;
    fn(b);
    if (Array.isArray(b.items)) stack.push(...b.items);
    if (Array.isArray(b.columns)) {
      for (const col of b.columns) if (Array.isArray(col)) stack.push(...col);
    }
  }
}

function findBlocks(site: SiteDocument, postId: string): BlockNode[] {
  const found: BlockNode[] = [];
  for (const doc of allDocs(site)) {
    for (const section of sectionsOf(doc)) {
      for (const block of section) {
        walkBlock(block, (b) => { if (b.id === postId) found.push(b); });
      }
    }
  }
  return found;
}

/** Remove every block with this id, wherever it sits (sections,
 *  sub-pages, nested containers). Returns how many were removed. */
function removeBlocksById(site: SiteDocument, postId: string): number {
  let removed = 0;
  // Hunt 12: iterative in-place filtering (the recursive filter
  // overflowed on deeply nested containers).
  const arrays: BlockNode[][] = [];
  for (const doc of allDocs(site)) {
    doc.header = doc.header ?? [];
    doc.blocks = doc.blocks ?? [];
    doc.footer = doc.footer ?? [];
    arrays.push(doc.header, doc.blocks, doc.footer);
  }
  while (arrays.length > 0) {
    const blocks = arrays.pop() as BlockNode[];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i] as BlockNode;
      if (b && b.id === postId) {
        blocks.splice(i, 1);
        removed += 1;
        continue;
      }
      if (b && Array.isArray(b.items)) arrays.push(b.items);
      if (b && Array.isArray(b.columns)) {
        for (const col of b.columns) if (Array.isArray(col)) arrays.push(col);
      }
    }
  }
  return removed;
}

/** Replace the reader-visible text of one block (recursing into
 *  containers). Returns true when anything was replaced. Hunt 11:
 *  hero subtitles, link destinations, code, list items, table
 *  cells, nav labels and image alt/caption all leaked past a
 *  replace-text patch before. */
function redactText(block: BlockNode, replacement: string): boolean {
  let changed = false;
  walkBlock(block, (b) => {
    switch (b.type) {
      case "h1": case "h2": case "h3": case "p": case "quote": case "code":
        b.text = replacement; delete b.runs; changed = true; break;
      case "link":
        b.text = replacement; delete b.runs; delete b.href; changed = true; break;
      case "hero":
        b.title = replacement; b.text = replacement; delete b.subtitle; delete b.runs; changed = true; break;
      case "series-grid":
        if (b.title !== undefined) { b.title = replacement; changed = true; } break;
      case "list": {
        // Hunt 12: iterative (deep list nesting overflowed).
        const stack: unknown[] = Array.isArray(b.listItems) ? [...b.listItems] : [];
        while (stack.length > 0) {
          const item = stack.pop() as { text?: string; runs?: unknown; children?: unknown } | null;
          if (item && typeof item === "object") {
            item.text = replacement; delete item.runs; changed = true;
            if (Array.isArray(item.children)) stack.push(...item.children);
          }
        }
        break;
      }
      case "table":
        if (b.caption !== undefined) { b.caption = replacement; changed = true; }
        if (Array.isArray(b.rows)) {
          for (const row of b.rows) {
            if (!Array.isArray(row)) continue;
            for (const cell of row) {
              if (cell && typeof cell === "object") { cell.text = replacement; delete cell.runs; changed = true; }
            }
          }
        }
        break;
      case "nav": case "docs-sidebar":
        // Item blocks are walked as children; their text/href are
        // handled by the link case only when typed "link" — nav
        // items carry text/href on the item itself either way.
        break;
      case "img": case "video": case "audio":
        // Hunt 12: video/audio caption+alt leaked (only img was done).
        if (b.alt) { b.alt = replacement; changed = true; }
        if (b.caption) { b.caption = replacement; changed = true; }
        break;
      case "app":
        // Hunt 12: an app block's srcdoc/src is reader-visible
        // content; replace-text left it fully readable (and
        // reported not-applied). Clear it.
        if (b.appSrcdoc || b.appSrc) {
          delete b.appSrcdoc; delete b.appSrc; b.text = replacement; changed = true;
        }
        break;
      default:
        if (b.text !== undefined && ["cards", "cols", "gallery"].includes(b.type) === false) {
          // Unknown/other typed blocks carrying text (nav items).
          b.text = replacement; delete b.runs; if (b.href) delete b.href; changed = true;
        }
    }
  });
  return changed;
}

/** Replace the media source of one block (recursing into
 *  containers); alt/caption/poster would re-describe the removed
 *  media, so they are cleared. */
function redactMedia(block: BlockNode, replacement: string): boolean {
  let changed = false;
  walkBlock(block, (b) => {
    if (b.type === "img" || b.type === "video" || b.type === "audio") {
      b.src = replacement;
      delete b.poster; delete b.alt; delete b.caption;
      changed = true;
    }
    // Hunt 12: replace-media left app blocks untouched.
    if (b.type === "app" && (b.appSrcdoc || b.appSrc)) {
      delete b.appSrcdoc; delete b.appSrc;
      changed = true;
    }
  });
  return changed;
}

/** Apply patches to a site document at render time. Pure function:
 *  the input document is never mutated (it is deep-cloned first).
 *  Returns the redacted document plus a list of what changed, so the
 *  reader can be told — e.g. "[This text was removed by moderation]".
 *  A whole-domain removal returns an empty placeholder document and
 *  removed: true. */
export function applyModerationPatches(
  site: SiteDocument,
  patches: ModerationPatch[],
): ModeratedDocument {
  const { effective, superseded } = resolveEffectivePatches(patches);
  const changes: ModerationChange[] = superseded.map(({ patch, supersededBy }) => ({
    patchId: patch.id,
    tier: patch.authorTier,
    action: patch.action,
    targetDomain: patch.target.domain,
    postId: patch.target.postId,
    status: "superseded" as const,
    detail: `${TIER_LABELS[patch.authorTier]} patch ${patch.id} was superseded by ${TIER_LABELS[supersededBy.authorTier]} patch ${supersededBy.id}.`,
    reason: `A higher-tier patch already covers this content.`,
  }));

  const doc = cloneDocument(site);

  // Whole-domain / whole-subdomain removal wins over everything else
  // on this site. Only a patch whose target domain matches this site
  // (or is its parent — a registrar removing a subdomain they own is
  // expressed with the subdomain as the target domain) applies here.
  const domainRemoval = effective.find(
    (p) =>
      p.action === "remove" &&
      p.target.kind !== "post" &&
      !p.target.postId &&
      (p.target.domain === doc.domain || doc.domain.endsWith(`.${p.target.domain}`)),
  );
  if (domainRemoval) {
    const removedDoc: SiteDocument = {
      ...doc,
      title: "[This site was removed by moderation]",
      header: [],
      blocks: [],
      footer: [],
      nav: [],
      pages: {},
    };
    changes.push({
      patchId: domainRemoval.id,
      tier: domainRemoval.authorTier,
      action: "remove",
      targetDomain: domainRemoval.target.domain,
      status: "applied",
      detail: `This site was removed by ${TIER_LABELS[domainRemoval.authorTier]} moderation: ${domainRemoval.reason}`,
    });
    // Every other effective patch is moot once the site is gone.
    for (const p of effective) {
      if (p.id === domainRemoval.id) continue;
      changes.push({
        patchId: p.id,
        tier: p.authorTier,
        action: p.action,
        targetDomain: p.target.domain,
        postId: p.target.postId,
        status: "not-applied",
        detail: `Patch ${p.id} did not apply — the site was removed.`,
        reason: "The site was removed by a higher-priority removal patch.",
      });
    }
    return { document: removedDoc, removed: true, changes };
  }

  const appliesToSite = (p: ModerationPatch): boolean =>
    p.target.domain === doc.domain || doc.domain.endsWith(`.${p.target.domain}`);

  for (const patch of effective) {
    if (!appliesToSite(patch)) {
      changes.push({
        patchId: patch.id,
        tier: patch.authorTier,
        action: patch.action,
        targetDomain: patch.target.domain,
        postId: patch.target.postId,
        status: "not-applied",
        detail: `Patch ${patch.id} targets ${patch.target.domain}, not this site (${doc.domain}).`,
        reason: "The patch targets a different domain.",
      });
      continue;
    }
    const postId = patch.target.postId;
    // Blocks this patch reaches: the named post wherever it sits
    // (sub-pages and nested containers included), or every top-level
    // block of the root and its sub-pages for a domain-wide patch
    // (the redact helpers recurse from there).
    const scoped: BlockNode[] = postId
      ? findBlocks(doc, postId)
      : allDocs(doc).flatMap((d) => sectionsOf(d).flat());

    if (patch.action === "remove") {
      if (!postId) {
        changes.push({
          patchId: patch.id,
          tier: patch.authorTier,
          action: "remove",
          targetDomain: patch.target.domain,
          status: "not-applied",
          detail: `Removal patch ${patch.id} names no post, so nothing was removed.`,
          reason: "A post removal must name the post to remove.",
        });
        continue;
      }
      const removedCount = removeBlocksById(doc, postId);
      if (removedCount === 0) {
        changes.push({
          patchId: patch.id,
          tier: patch.authorTier,
          action: "remove",
          targetDomain: patch.target.domain,
          postId,
          status: "not-applied",
          detail: `Removal patch ${patch.id} matched no post — nothing was removed.`,
          reason: `No post with id "${postId}" exists on this site.`,
        });
      } else {
        changes.push({
          patchId: patch.id,
          tier: patch.authorTier,
          action: "remove",
          targetDomain: patch.target.domain,
          postId,
          status: "applied",
          detail: `A post was removed by ${TIER_LABELS[patch.authorTier]} moderation: ${patch.reason}`,
        });
      }
      continue;
    }

    if (patch.action === "replace-text") {
      let changed = false;
      for (const block of scoped) {
        if (redactText(block, patch.replacementText ?? "")) changed = true;
      }
      if (!postId) {
        // Hunt 12: domain-wide redaction left the site title and
        // nav labels/hrefs (root + sub-pages) reader-visible.
        const replacement = patch.replacementText ?? "";
        for (const d of allDocs(doc)) {
          if (typeof d.title === "string" && d.title && d.title !== replacement) {
            d.title = replacement;
            changed = true;
          }
          if (Array.isArray(d.nav)) {
            for (const n of d.nav) {
              if (n && typeof n === "object") {
                if (n.label !== replacement) { n.label = replacement; changed = true; }
                const home = `arknetz://${doc.domain}/`;
                if (n.href !== home) { n.href = home; changed = true; }
              }
            }
          }
        }
      }
      if (!changed) {
        changes.push({
          patchId: patch.id,
          tier: patch.authorTier,
          action: "replace-text",
          targetDomain: patch.target.domain,
          postId,
          status: "not-applied",
          detail: `Text patch ${patch.id} matched no text on this site.`,
          reason: postId ? `No text block with id "${postId}" exists here.` : "This site has no text blocks to replace.",
        });
        continue;
      }
      changes.push({
        patchId: patch.id,
        tier: patch.authorTier,
        action: "replace-text",
        targetDomain: patch.target.domain,
        postId,
        status: "applied",
        detail:
          `Text was replaced by ${TIER_LABELS[patch.authorTier]} moderation: ${patch.reason} ` +
          `(replacement: "${patch.replacementText ?? ""}")`,
      });
      continue;
    }

    // replace-media
    let mediaChanged = false;
    for (const block of scoped) {
      if (redactMedia(block, patch.replacementMedia ?? "")) mediaChanged = true;
    }
    if (!mediaChanged) {
      changes.push({
        patchId: patch.id,
        tier: patch.authorTier,
        action: "replace-media",
        targetDomain: patch.target.domain,
        postId,
        status: "not-applied",
        detail: `Media patch ${patch.id} matched no image, video or audio on this site.`,
        reason: postId ? `No media block with id "${postId}" exists here.` : "This site has no media blocks to replace.",
      });
      continue;
    }
    changes.push({
      patchId: patch.id,
      tier: patch.authorTier,
      action: "replace-media",
      targetDomain: patch.target.domain,
      postId,
      status: "applied",
      detail: `Media was replaced by ${TIER_LABELS[patch.authorTier]} moderation: ${patch.reason}`,
    });
  }

  return { document: doc, removed: false, changes };
}

// ---------------------------------------------------------------------------
// Master Admin Panel view-model (core data — the UI copy lives in
// moderation-ui.ts; the coordinator wires the DOM later)
// ---------------------------------------------------------------------------

export interface AdminPanelDomainRow {
  domain: string;
  owner: string;
  backend: string;
  patchCount: number;
}

export interface MasterAdminPanelData {
  visible: true;
  isMaster: true;
  heading: string;
  domains: AdminPanelDomainRow[];
  patches: ModerationPatch[];
  totalPatches: number;
}

/** The Master Admin Panel's data — or null when the active account
 *  is not the Root Master. The panel is hidden ENTIRELY for anyone
 *  else (no empty shell, no disabled buttons): callers must treat
 *  null as "render nothing". */
export function masterAdminPanelData(
  activeGithubLogin: string | null | undefined,
  entries: RegistryEntry[],
  patches: ModerationPatch[],
): MasterAdminPanelData | null {
  if (!isRootMaster(activeGithubLogin)) return null;
  const domains: AdminPanelDomainRow[] = entries.map((e) => ({
    domain: e.domain,
    owner: e.owner,
    backend: e.backend,
    patchCount: patches.filter((p) => p.target.domain === e.domain).length,
  }));
  return {
    visible: true,
    isMaster: true,
    heading: "Master Admin Panel",
    domains,
    patches: [...patches].sort((a, b) => b.createdAt - a.createdAt),
    totalPatches: patches.length,
  };
}
