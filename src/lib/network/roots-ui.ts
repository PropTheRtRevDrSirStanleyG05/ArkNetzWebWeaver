// ArkNetzWebWeaver — Root Registries Settings UI (multi-root peering,
// hunt 9). Pure view model + HTML render for the Settings "Root
// Registries" list (docs/MULTI-ROOT-DESIGN.md §2, §5.1, §6 step 1):
// add / remove / reorder, primary picker. NO DOM here and NO network —
// the shell (panels.ts / main.ts) wires the buttons to the roots store
// and re-renders. The existing rootRegistriesView() in accounts-ui.ts
// (primary repo + secondary repo strings) is left untouched.
//
// Licence: MIT. No new dependencies.

import type { RootRegistryList } from "../roots.js";
import type { ResolvedEntry } from "../registry.js";

export interface RootRegistryRowView {
  id: string;
  repo: string;
  label: string;
  manifestUrl: string;
  isPrimary: boolean;
  /** False for the last remaining root — removing it is refused. */
  canRemove: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
}

export interface RootRegistriesListView {
  rows: RootRegistryRowView[];
  primaryRepo: string;
  addLabel: string;
  note: string;
  /** Shown under the list after an add/remove/reorder/primary change. */
  status?: string;
}

/**
 * View model for the Settings "Root Registries" list from a stored
 * v1 list: one primary (the default root, whose sites the client sees
 * first) plus optional secondary community registries, without
 * fragmenting the main web. List order is the peer fallback order.
 */
export function rootRegistriesListView(
  list: RootRegistryList,
  status?: string,
): RootRegistriesListView {
  const rows = list.roots.map((root, i) => ({
    id: root.id,
    repo: root.repo,
    label: root.label,
    manifestUrl: root.manifestUrl,
    isPrimary: root.primary,
    canRemove: list.roots.length > 1,
    canMoveUp: i > 0,
    canMoveDown: i < list.roots.length - 1,
  }));
  const primary = list.roots.find((r) => r.primary) ?? list.roots[0];
  return {
    rows,
    primaryRepo: primary?.repo ?? "",
    addLabel: "+ Add a community registry",
    note: "A fork can point its primary at its own registry and still add this one as a secondary, so its users keep seeing sites made on the main network. The first entry is the primary — sites there are the main web you browse; peers are consulted only when the primary has no entry for a domain.",
    ...(status !== undefined ? { status } : {}),
  };
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Render the list to HTML. Each row carries data-root-id and buttons
 * with data-root-action ("primary" | "up" | "down" | "remove"); the
 * shell wires them by those attributes. The add form is
 * #an-root-repo-input + #an-root-add-btn; feedback goes in
 * #an-root-status (role=status).
 */
export function renderRootRegistriesHtml(view: RootRegistriesListView): string {
  const rows = view.rows
    .map(
      (row) => `<li data-root-id="${esc(row.id)}">
        <strong>${esc(row.label)}</strong>
        <span>${esc(row.repo)}</span>
        ${row.isPrimary ? `<span>Primary registry — sites here are the main web you browse</span>` : `<span>Secondary community registry — its sites are listed alongside the primary</span>`}
        <span>
          ${row.isPrimary ? "" : `<button type="button" data-root-action="primary">Make primary</button>`}
          <button type="button" data-root-action="up" ${row.canMoveUp ? "" : "disabled"}>Move up</button>
          <button type="button" data-root-action="down" ${row.canMoveDown ? "" : "disabled"}>Move down</button>
          ${row.canRemove ? `<button type="button" data-root-action="remove">Remove</button>` : ""}
        </span>
      </li>`,
    )
    .join("\n");
  return `<p class="an-note">${esc(view.note)}</p>
    <ul>${rows}</ul>
    <label>Community registry repo (owner/repo) <input id="an-root-repo-input" type="text" placeholder="community/alt-root" autocomplete="off"></label>
    <button id="an-root-add-btn" type="button">${esc(view.addLabel)}</button>
    <div id="an-root-status" role="status">${view.status ? esc(view.status) : ""}</div>`;
}

/**
 * Reader attribution + diagnostics for a resolution (design §4, §6
 * step 3). Returns "" for a plain primary-root hit with no conflicts
 * — the default path stays quiet. Otherwise:
 * - a peer answer is attributed ("Resolved via … root"),
 * - a Wayback answer is labelled as archived content with its
 *   snapshot date, never as a live registration,
 * - a domain claimed in two roots shows a notice naming both roots
 *   (the winner still wins; the losing claim is never shown as an
 *   alternative site),
 * - a <details> diagnostics view lists every attempt in order.
 * Pure HTML — the shell prepends it to the rendered site.
 */
export function renderResolutionNoteHtml(
  resolved: ResolvedEntry,
  primaryRootId = "stanbeyond-main",
): string {
  const notes: string[] = [];
  if (resolved.viaKind === "wayback" && resolved.snapshot) {
    notes.push(
      `Archived copy — restored from a Wayback Machine snapshot dated ${esc(resolved.snapshot.displayDate)}. This is not a live registration.`,
    );
  } else if (resolved.viaRootId !== primaryRootId) {
    notes.push(
      `Resolved via the ${esc(resolved.viaLabel)} (${esc(resolved.viaRepo)}) — the primary root has no entry for this domain.`,
    );
  }
  if (resolved.conflicts.length > 0) {
    const names = resolved.conflicts
      .map((c) => `${esc(c.label)} (${esc(c.repo)})`)
      .join(", ");
    notes.push(
      `Also claimed by ${names} — the ${esc(resolved.viaLabel)} (${esc(resolved.viaRepo)}) entry wins; the other claim is not shown as an alternative site.`,
    );
  }
  if (notes.length === 0) return "";
  const attempts = resolved.attempts
    .map(
      (a) =>
        `<li>${esc(a.rootId)} — ${esc(a.kind)}: ${esc(a.outcome)}${a.detail ? ` — ${esc(a.detail)}` : ""}</li>`,
    )
    .join("\n");
  return (
    notes.map((n) => `<p class="an-note">${n}</p>`).join("\n") +
    `\n<details><summary>Resolution details</summary><ul>${attempts}</ul></details>`
  );
}
