// ArkNetzWebWeaver — shared block renderer (reader + builder share this).
// This is the ONE renderer. The visual builder (next phase) must call
// renderBlock / renderSiteDocument from this module and never write its
// own renderer — that is how editor and reader stay identical (thread
// turn 19: "same TypeScript block renderer for editor and reader").
// Output is standard HTML5 + CSS3: semantic elements, CSS Custom
// Properties for the theme, no inline scripts, no raw HTML from blocks.
// Every text value is escaped; every URL is allow-listed to https: IA /
// raw.githubusercontent.com / the site's own domain, or arknetz: deep
// links. Unknown block types render as a visible placeholder, never as
// raw content and never silently dropped.

import type { BlockNode, ListItem, SiteDocument, TableCell } from "./types.js";
import { escapeHtml, isSafeUrl, renderInlineRuns } from "./inline.js";
import { plainText } from "./inline.js";
import { injectAppBridgeShim } from "./viewer/app-bridge.js";

export { escapeHtml, isSafeUrl };

/** True for an arknetz:// deep link — the app's own scheme, which must
 *  NEVER be loaded top-level in the WebView (WebKitGTK cannot load it
 *  and the whole app UI is replaced by an error page; T1, 2026-11-20).
 *  Such links are intercepted by installArknetzLinkInterceptor and
 *  routed through the shell's internal navigation instead. */
export function isArknetzUrl(href: string | null | undefined): href is string {
  return typeof href === "string" && href.startsWith("arknetz://");
}

/** Marker attribute for arknetz:// anchors, so the shell's delegated
 *  click handler (and a visual QA pass) can tell an internal link from
 *  an external one without parsing hrefs. Inline-run links
 *  (src/lib/inline.ts, not touched here) carry no marker — the handler
 *  matches on the href prefix, so they are intercepted too. */
function arknetzLinkAttrs(href: string): string {
  return isArknetzUrl(href) ? ` data-arknetz-link="true"` : "";
}

/** Minimal click-root shape: a real HTMLElement / Document satisfies
 *  it, and tests can pass a mock that records the listener. */
export interface ArknetzLinkRoot {
  addEventListener(type: "click", listener: (event: MouseEvent) => void): void;
  removeEventListener(type: "click", listener: (event: MouseEvent) => void): void;
}

/** True for an http(s):// link — an external web page, never an
 *  ArkNetz site. Clicking one must never top-level-navigate the app
 *  WebView away to it (5a, 2026-11-20: that destroyed the app UI just
 *  like an arknetz:// click did under T1); it opens externally. */
export function isExternalWebUrl(href: string | null | undefined): href is string {
  return typeof href === "string" && (href.startsWith("https://") || href.startsWith("http://"));
}

/** Options for the link interceptor. */
export interface ArknetzLinkInterceptorOptions {
  /** Where https:/http: clicks go. Defaults to window.open(href,
   *  "_blank", "noopener") — the same external-open idiom the OAuth
   *  sign-in and Save Page Now flows already use — when a window
   *  exists; tests inject a stub. */
  openExternal?: (href: string) => void;
}

/** Delegated interception for arknetz:// links (T1). Attach once to a
 *  container that outlives its content — the shell attaches it to the
 *  whole document, so it covers the reader, the editor preview, the
 *  docs sidebar, series grids and link blocks wherever they render.
 *  A click on an arknetz:// anchor never reaches the WebView as a
 *  top-level navigation: preventDefault() stops the load and `navigate`
 *  routes it through the registry resolver like a typed address.
 *  A click on an https:/http: anchor is likewise preventDefaulted and
 *  handed to `openExternal` instead of top-level-navigating the app
 *  WebView away to the external site (5a). Other links (mailto:, …)
 *  are left completely alone.
 *  Returns an uninstall function. */
export function installArknetzLinkInterceptor(
  root: ArknetzLinkRoot,
  navigate: (href: string) => void,
  options?: ArknetzLinkInterceptorOptions,
): () => void {
  const openExternal = options?.openExternal ?? ((href: string): void => {
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(href, "_blank", "noopener");
    }
  });
  const onClick = (event: MouseEvent): void => {
    if (typeof event.button === "number" && event.button !== 0) return;
    const target = event.target as unknown as {
      closest?: (selector: string) => { getAttribute: (name: string) => string | null } | null;
    } | null;
    const anchor = target?.closest?.("a[href]") ?? null;
    const href = anchor?.getAttribute("href") ?? null;
    if (isArknetzUrl(href)) {
      event.preventDefault();
      navigate(href);
      return;
    }
    if (isExternalWebUrl(href)) {
      event.preventDefault();
      openExternal(href);
    }
  };
  root.addEventListener("click", onClick);
  return () => root.removeEventListener("click", onClick);
}

/** Options for rendering. `appBridgeToken` / `appBridgeTokens` carry the
 *  per-iframe save-bridge session id(s) issued by an AppSaveBridge
 *  (src/lib/viewer/app-bridge.ts) for this site's domain. When present,
 *  an ["app", ...] srcdoc gets the bridge shim + CSP meta injected; when
 *  absent the app renders exactly as before, with no save API — the
 *  renderer never invents a session id, because only the bridge (which
 *  owns the store and the session registry) may issue one. Tokens are
 *  looked up by block id first, then the single-token fallback. */
export interface RenderOptions {
  appBridgeToken?: string;
  appBridgeTokens?: ReadonlyMap<string, string>;
  /** Rewrite a safe href before it is emitted — the static export
   *  uses it to turn same-domain arknetz:// links into relative URLs
   *  (hunt 4: arknetz:// hrefs are dead in a normal browser, so an
   *  exported site's nav did nothing). In-app rendering passes no
   *  rewriter, so arknetz:// hrefs stay as-is and the shell's link
   *  interceptor keeps routing them internally. The rewriter MUST
   *  return a safe href; it runs after the allow-list check. */
  rewriteHref?: (href: string) => string;
}

function appBridgeTokenFor(block: BlockNode, options?: RenderOptions): string | undefined {
  if (!options) return undefined;
  if (block.id && options.appBridgeTokens?.has(block.id)) return options.appBridgeTokens.get(block.id);
  return options.appBridgeToken;
}

/** Render a block's text field: inline runs when the block carries
 *  formatting, plain escaped text otherwise. */
function renderText(block: BlockNode, options?: RenderOptions): string {
  if (Array.isArray(block.runs) && block.runs.length > 0) return renderInlineRuns(block.runs, options?.rewriteHref);
  return escapeHtml(block.text ?? "");
}

/** A safe href, rewritten when the caller supplied a rewriter. The
 *  data-arknetz-link marker is computed from the FINAL href, so an
 *  exported relative link carries no marker (there is no interceptor
 *  in a static export) while an in-app arknetz:// link keeps it. */
function outHref(raw: string | null | undefined, options?: RenderOptions): string {
  if (!raw) return "#";
  return options?.rewriteHref ? options.rewriteHref(raw) : raw;
}

/** Plain text of a block (runs or text), for diffs and summaries. */
export function blockPlainText(block: BlockNode): string {
  return Array.isArray(block.runs) && block.runs.length > 0 ? plainText(block.runs) : (typeof block.text === "string" ? block.text : "");
}

function safeSrc(src: string | undefined): string | null {
  if (!src) return null;
  return isSafeUrl(src) ? src : null;
}

export function visibilityClasses(block: BlockNode): string {
  const v = block.visibleOn;
  // Hunt 12: a non-array visibleOn from malformed JSON crashed here.
  if (!Array.isArray(v) || v.length === 3) return "";
  const hidden: string[] = [];
  if (!v.includes("desktop")) hidden.push("an-hide-desktop");
  if (!v.includes("tablet")) hidden.push("an-hide-tablet");
  if (!v.includes("mobile")) hidden.push("an-hide-mobile");
  return hidden.join(" ");
}

/** Hunt 12: crafted documents nesting containers thousands deep
 *  overflowed the call stack. Past this depth a placeholder renders
 *  instead — far beyond any real layout nesting. */
const MAX_RENDER_DEPTH = 100;

/** The shared renderer: editor and reader both call this, never a fork. */
export function renderBlock(block: BlockNode, options?: RenderOptions, depth = 0): string {
  if (!block || typeof block !== "object") return `<p class="an-unknown">[invalid block]</p>`;
  if (depth > MAX_RENDER_DEPTH) return `<p class="an-unknown">[block nested too deeply]</p>`;
  const html = renderBlockInner(block, options, depth);
  const cls = visibilityClasses(block);
  return cls ? `<div class="${cls}">${html}</div>` : html;
}

/** Render a list item's text: inline runs when it carries formatting,
 *  plain escaped text otherwise. Children nest as the same list kind
 *  inside the <li>, so a nested list stays one semantic list. */
function renderListItem(item: ListItem, tag: "ul" | "ol", depth = 0, rewriteHref?: (href: string) => string): string {
  // Hunt 12: null items / non-array children from malformed JSON
  // crashed; deep nesting overflowed the stack.
  if (!item || typeof item !== "object") return `<li class="an-unknown">[invalid item]</li>`;
  if (depth > MAX_RENDER_DEPTH) return `<li class="an-unknown">[list nested too deeply]</li>`;
  const inner = Array.isArray(item.runs) && item.runs.length > 0 ? renderInlineRuns(item.runs, rewriteHref) : escapeHtml(item.text ?? "");
  const kids =
    Array.isArray(item.children) && item.children.length > 0
      ? `<${tag}>${item.children.map((c) => renderListItem(c, tag, depth + 1, rewriteHref)).join("")}</${tag}>`
      : "";
  return `<li>${inner}${kids}</li>`;
}

/** Render a table cell: inline runs when it carries formatting, plain
 *  escaped text otherwise. */
function renderTableCell(cell: TableCell, rewriteHref?: (href: string) => string): string {
  if (!cell || typeof cell !== "object") return "";
  return Array.isArray(cell.runs) && cell.runs.length > 0 ? renderInlineRuns(cell.runs, rewriteHref) : escapeHtml(cell.text ?? "");
}

function renderBlockInner(block: BlockNode, options?: RenderOptions, depth = 0): string {
  if (!block || typeof block !== "object") return `<p class="an-unknown">[invalid block]</p>`;
  if (depth > MAX_RENDER_DEPTH) return `<p class="an-unknown">[block nested too deeply]</p>`;
  switch (block.type) {
    case "list": {
      // A malformed list (no listItems array — e.g. hand-written JSON)
      // renders as a visible placeholder, never as raw content.
      if (!Array.isArray(block.listItems)) return `<p class="an-unknown">[invalid list block]</p>`;
      const tag = block.listStyle === "ol" ? "ol" : "ul";
      return `<${tag} class="an-list">${block.listItems.map((i) => renderListItem(i, tag, 0, options?.rewriteHref)).join("")}</${tag}>`;
    }
    case "table": {
      // Same guard as lists: malformed rows render as a placeholder.
      if (!Array.isArray(block.rows) || block.rows.length === 0 || !block.rows.every((r) => Array.isArray(r))) {
        return `<p class="an-unknown">[invalid table block]</p>`;
      }
      const header = block.headerRow !== false;
      const caption = block.caption ? `<caption>${escapeHtml(block.caption)}</caption>` : "";
      const head = header
        ? `<thead><tr>${(block.rows[0] as TableCell[]).map((c) => `<th scope="col">${renderTableCell(c, options?.rewriteHref)}</th>`).join("")}</tr></thead>`
        : "";
      const bodyRows = header ? block.rows.slice(1) : block.rows;
      const body = `<tbody>${bodyRows.map((row) => `<tr>${row.map((c) => `<td>${renderTableCell(c, options?.rewriteHref)}</td>`).join("")}</tr>`).join("")}</tbody>`;
      return `<div class="an-table-wrap"><table class="an-table">${caption}${head}${body}</table></div>`;
    }
    case "h1":
      return `<h1>${renderText(block, options)}</h1>`;
    case "h2":
      return `<h2>${renderText(block, options)}</h2>`;
    case "h3":
      return `<h3>${renderText(block, options)}</h3>`;
    case "p":
      return `<p>${renderText(block, options)}</p>`;
    case "quote":
      return `<blockquote>${renderText(block, options)}</blockquote>`;
    case "code":
      return `<pre><code${block.language ? ` data-language="${escapeHtml(block.language)}"` : ""}>${escapeHtml(block.text ?? "")}</code></pre>`;
    case "link": {
      const href = outHref(safeSrc(block.href), options);
      return `<p><a href="${escapeHtml(href)}"${arknetzLinkAttrs(href)} rel="noopener">${renderText(block, options) || escapeHtml(block.href ?? "")}</a></p>`;
    }
    case "hero":
      // Hunt 7: the hero title was an <h1>, so every site with a hero
      // rendered TWO h1s — the site title (<h1 class="an-title">,
      // renderer.ts:381) plus the hero — and the editor showed the
      // same document three times (canvas + preview), landing at 5
      // h1s with the editor open. The site title stays the page's
      // one h1; the hero is an h2 that keeps the h1 look via
      // .an-hero h2 in READER_CSS below. An "h1" content block still
      // renders <h1> — that is the site author's own heading, not a
      // second title the renderer adds.
      return `<section class="an-hero"><h2>${escapeHtml(block.title ?? block.text ?? "")}</h2>${block.subtitle ? `<p class="an-subtitle">${escapeHtml(block.subtitle)}</p>` : ""}</section>`;
    case "nav": {
      const items = (Array.isArray(block.items) ? block.items : [])
        .map((i) => {
          if (!i || typeof i !== "object") return "";
          const href = outHref(safeSrc(i.href), options);
          return `<a href="${escapeHtml(href)}"${arknetzLinkAttrs(href)}>${escapeHtml(i.text ?? "")}</a>`;
        })
        .join("");
      return `<nav class="an-nav">${items}</nav>`;
    }
    case "cols": {
      const cols = (Array.isArray(block.columns) ? block.columns : [])
        .map((col) => `<div class="an-col">${(Array.isArray(col) ? col : []).map((b) => renderBlock(b, options, depth + 1)).join("")}</div>`)
        .join("");
      return `<div class="an-cols">${cols}</div>`;
    }
    case "cards": {
      const cards = (Array.isArray(block.items) ? block.items : [])
        .map((i) => `<article class="an-card">${renderBlock(i, options, depth + 1)}</article>`)
        .join("");
      return `<div class="an-cards">${cards}</div>`;
    }
    case "series-grid": {
      const items = (Array.isArray(block.items) ? block.items : [])
        .map((i) => `<article class="an-card">${renderBlock(i, options, depth + 1)}</article>`)
        .join("");
      return `<section class="an-series"><h2>${escapeHtml(block.title ?? "Series")}</h2><div class="an-cards">${items}</div></section>`;
    }
    case "img": {
      // No source at all: plain language, not a bare "[blocked]". The
      // block is empty because nothing was attached yet — the fix is to
      // attach a file or link an IA account, and the message says so.
      if (!block.src) {
        return `<p class="an-blocked">Image not attached yet — attach a file, or link an Internet Archive account in Settings so it can be uploaded stealthily and embedded as a hotlink.</p>`;
      }
      const src = safeSrc(block.src);
      if (!src) return `<p class="an-blocked">[image blocked: unsafe source]</p>`;
      // Hunt 11: focalPoint comes from the site document (network
      // JSON) — unvalidated values broke out of the style attribute
      // (x: '0" onerror="…' injected an event handler). Only finite
      // numbers, clamped to the documented 0-100 range, are emitted.
      const focalAxis = (v: unknown): number =>
        typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 50;
      const focal = block.focalPoint
        ? ` style="object-position:${focalAxis(block.focalPoint.x)}% ${focalAxis(block.focalPoint.y)}%"`
        : "";
      const alt = block.decorative ? "" : (block.alt ?? "");
      const caption = block.caption ?? (block.decorative ? "" : (block.alt ?? ""));
      const aria = block.decorative ? ` aria-hidden="true"` : "";
      return `<figure><img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="lazy"${focal}${aria}>${caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ""}</figure>`;
    }
    case "video": {
      const src = safeSrc(block.src);
      if (!src) return `<p class="an-blocked">[video blocked: unsafe source]</p>`;
      const poster = safeSrc(block.poster);
      return `<video src="${escapeHtml(src)}" controls preload="metadata"${poster ? ` poster="${escapeHtml(poster)}"` : ""}></video>`;
    }
    case "docs-sidebar": {
      const items = (Array.isArray(block.items) ? block.items : [])
        .map((i) => {
          if (!i || typeof i !== "object") return "";
          const href = outHref(safeSrc(i.href), options);
          return `<li><a href="${escapeHtml(href)}"${arknetzLinkAttrs(href)}>${escapeHtml(i.text ?? "")}</a></li>`;
        })
        .join("");
      return `<aside class="an-docs-sidebar"><ul>${items}</ul></aside>`;
    }
    case "gallery": {
      const items = (Array.isArray(block.items) ? block.items : [])
        .map((i) => renderBlockInner(i, options, depth + 1))
        .join("");
      return `<div class="an-gallery">${items}</div>`;
    }
    case "audio": {
      const src = safeSrc(block.src);
      if (!src) return `<p class="an-blocked">[audio blocked: unsafe source]</p>`;
      return `<audio src="${escapeHtml(src)}" controls preload="metadata"></audio>`;
    }
    case "app": {
      // Sandboxed HTML app/game, thread turn 15: NEVER injected into the
      // main DOM. Sandboxed iframe only, no top navigation, no popups.
      // Cap ~150 KB is enforced at publish time (builder phase), not here.
      // Save bridge (PROTOCOL.md §7, src/lib/viewer/app-bridge.ts): when
      // the caller passed a per-iframe session id, the shim + CSP meta
      // are injected into the srcdoc so the app gets window.ArkNetzSave
      // (save/load/delete/list via postMessage only). Without a session
      // id there is no shim and no save API. URL-sourced apps (appSrc)
      // never get a shim — the bridge serves srcdoc iframes only, whose
      // origin is the opaque "null" the bridge authenticates against.
      if (typeof block.appSrcdoc === "string" && block.appSrcdoc) {
        const token = appBridgeTokenFor(block, options);
        const srcdoc = token ? injectAppBridgeShim(block.appSrcdoc, token) : block.appSrcdoc;
        return `<iframe class="an-app" title="Embedded app" sandbox="allow-scripts allow-pointer-lock" referrerpolicy="no-referrer" srcdoc="${escapeHtml(srcdoc)}"></iframe>`;
      }
      const src = safeSrc(block.appSrc);
      if (!src) return `<p class="an-blocked">[app blocked: no safe source]</p>`;
      return `<iframe class="an-app" title="Embedded app" sandbox="allow-scripts allow-pointer-lock" referrerpolicy="no-referrer" src="${escapeHtml(src)}"></iframe>`;
    }
    default:
      return `<p class="an-unknown">[unsupported block: ${escapeHtml(String((block as BlockNode).type ?? "unknown"))}]</p>`;
  }
}

export const READER_CSS = `
:root{--an-accent:#2563eb;--an-fg:#111827;--an-bg:#ffffff;--an-muted:#6b7280}
.an-site{max-width:720px;margin:0 auto;padding:1.5rem;font-family:system-ui,sans-serif;color:var(--an-fg);background:var(--an-bg);line-height:1.6}
.an-site h1{font-size:2rem;line-height:1.2}.an-site h2{font-size:1.5rem}.an-site h3{font-size:1.25rem}
.an-site h1,.an-site h2,.an-site h3{overflow-wrap:break-word}
/* Hunt 7: the hero title is an h2 now (one h1 per page — the site
   title), but it keeps the h1 look it always had, here and at ≤480px. */
.an-hero h2{font-size:2rem;line-height:1.2}
.an-hero{padding:2rem 0;border-bottom:1px solid #e5e7eb;margin-bottom:1rem}
.an-subtitle{color:var(--an-muted);font-size:1.125rem}
.an-nav{display:flex;gap:1rem;flex-wrap:wrap;margin-bottom:1rem}
/* Hunt 7: site nav links were 26px tall — under the 44px tap-target
   bar on a phone. They are the renderer's own nav (typed nav block),
   so the renderer makes them thumb-sized; inline links inside
   paragraphs are untouched. */
.an-nav a{color:var(--an-accent);text-decoration:none;display:inline-flex;align-items:center;min-height:44px}
.an-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:1rem}
.an-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:1rem}
.an-card{border:1px solid #e5e7eb;border-radius:8px;padding:1rem}
.an-site img{max-width:100%;height:auto;border-radius:8px}
.an-site video,.an-site audio{max-width:100%}
.an-app{width:100%;min-height:320px;border:1px solid #e5e7eb;border-radius:8px}
.an-blocked,.an-unknown{color:var(--an-muted);font-style:italic}
.an-gallery{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:.75rem}
.an-gallery figure{margin:0}
.an-docs-sidebar{border-right:1px solid #e5e7eb;padding-right:1rem}
.an-docs-sidebar ul{list-style:none;padding:0;margin:0}
@media (max-width:480px){.an-hide-mobile{display:none}.an-site h1{font-size:1.6rem}.an-hero h2{font-size:1.6rem}.an-site pre code{white-space:pre-wrap;overflow-wrap:break-word}}
@media (min-width:481px) and (max-width:900px){.an-hide-tablet{display:none}}
@media (min-width:901px){.an-hide-desktop{display:none}}
blockquote{border-left:3px solid var(--an-accent);margin:1rem 0;padding-left:1rem;color:var(--an-muted)}
pre{background:#f3f4f6;padding:1rem;border-radius:8px;overflow:auto;max-width:100%;box-sizing:border-box}
.an-site pre code{white-space:pre}
.an-site{min-width:0;overflow-wrap:break-word}
.an-list{overflow-wrap:break-word}
.an-list li{overflow-wrap:break-word}
.an-table-wrap{overflow-x:auto;max-width:100%}
.an-table{border-collapse:collapse;width:100%}
.an-table caption{text-align:left;font-weight:600;padding:.25rem 0}
.an-table th,.an-table td{border:1px solid #e5e7eb;padding:.5rem;text-align:left;overflow-wrap:break-word;vertical-align:top}
.an-table th{background:#f3f4f6}
`;

export function renderSiteDocument(site: SiteDocument, options?: RenderOptions): string {
  // Hunt 11: the theme accent is site-document data interpolated
  // into a <style> block — a crafted accent ("red}</style><svg…")
  // broke out of the stylesheet into the reader DOM. Only a plain
  // hex colour is honoured; anything else falls back to the default.
  const rawAccent = site.theme?.accent;
  const accent = typeof rawAccent === "string" && /^#[0-9a-fA-F]{3,8}$/.test(rawAccent) ? rawAccent : "#2563eb";
  const header = (Array.isArray(site.header) ? site.header : []).map((b) => renderBlock(b, options)).join("\n");
  const footer = (Array.isArray(site.footer) ? site.footer : []).map((b) => renderBlock(b, options)).join("\n");
  const nav = (Array.isArray(site.nav) ? site.nav : [])
    .map((n) => {
      const href = outHref(n && isSafeUrl(n.href ?? "") ? n.href : null, options);
      return `<a href="${escapeHtml(href)}"${arknetzLinkAttrs(href)}>${escapeHtml(n?.label ?? "")}</a>`;
    })
    .join("");
  const body = (Array.isArray(site.blocks) ? site.blocks : []).map((b) => renderBlock(b, options)).join("\n");
  const css = READER_CSS.replace("#2563eb", accent);
  return `<article class="an-site" style="--an-accent:${escapeHtml(accent)}" data-domain="${escapeHtml(site.domain ?? "")}">
<style>${css}</style>
${nav ? `<nav class="an-nav">${nav}</nav>` : ""}
${header}
<h1 class="an-title">${escapeHtml(site.title ?? "")}</h1>
${body}
${footer ? `<footer>${footer}</footer>` : ""}
</article>`;
}
