// Tests: scrolling below the sticky topbar (hunt 4, H1/H2).
import test from "node:test";
import assert from "node:assert/strict";
import { isTopHiddenBelowTopbar, scrollBelowTopbar, scrollToSidebarSettings } from "../src/lib/scroll.js";
import type { ScrollTarget, ScrollViewport } from "../src/lib/scroll.js";

function target(top: number): ScrollTarget {
  return { getBoundingClientRect: () => ({ top, height: 20, bottom: top + 20 }) };
}

function viewport(scrollY: number, innerHeight: number): { vp: ScrollViewport; calls: number[] } {
  const calls: number[] = [];
  return {
    calls,
    vp: {
      scrollY,
      innerHeight,
      scrollTo: ({ top }: { top: number }) => {
        calls.push(top);
      },
    },
  };
}

test("scrollBelowTopbar lands the element below a 44px bar plus the gap", () => {
  const bar = target(0);
  (bar.getBoundingClientRect as () => { top: number; height: number; bottom: number }) = () => ({ top: 0, height: 44, bottom: 44 });
  const { vp, calls } = viewport(261, 844);
  scrollBelowTopbar(target(261), bar, 8, vp);
  assert.deepEqual(calls, [261 + 261 - 44 - 8]);
});

test("scrollBelowTopbar measures an 80px bar (360px topbar) and clamps at zero", () => {
  const bar = { getBoundingClientRect: () => ({ top: 0, height: 80, bottom: 80 }) };
  const { vp, calls } = viewport(0, 844);
  scrollBelowTopbar(target(10), bar, 8, vp);
  assert.deepEqual(calls, [0]);
});

test("scrollBelowTopbar falls back to 44px with no bar", () => {
  const { vp, calls } = viewport(100, 844);
  scrollBelowTopbar(target(200), null, 8, vp);
  assert.deepEqual(calls, [100 + 200 - 44 - 8]);
});

test("scrollBelowTopbar no-ops without a viewport (node)", () => {
  scrollBelowTopbar(target(200), null, 8, null);
});

test("isTopHiddenBelowTopbar flags tops under the bar and below the fold only", () => {
  const bar = { getBoundingClientRect: () => ({ top: 0, height: 44, bottom: 44 }) };
  const { vp } = viewport(0, 844);
  assert.equal(isTopHiddenBelowTopbar(target(10), bar, 8, vp), true);
  assert.equal(isTopHiddenBelowTopbar(target(52), bar, 8, vp), false);
  assert.equal(isTopHiddenBelowTopbar(target(500), bar, 8, vp), false);
  assert.equal(isTopHiddenBelowTopbar(target(900), bar, 8, vp), true);
  assert.equal(isTopHiddenBelowTopbar(target(500), bar, 8, null), false);
});

// Hunt 7: the Settings panel points at the sidebar, but the sidebar
// is hidden while any panel is active — the panel's "show me" button
// switches back to Browse, then this lands the IA settings heading
// below the sticky topbar. No-ops (never throws) with no document.
test("hunt 7: scrollToSidebarSettings lands the IA heading below the topbar", () => {
  scrollToSidebarSettings(); // no document in node — no-op, no throw
  const g = globalThis as unknown as { document?: unknown; window?: unknown };
  const prevDoc = g.document;
  const prevWin = g.window;
  try {
    // The stub answers only the IA heading; the topbar lookup finds
    // nothing, so the 44px fallback applies.
    g.document = { querySelector: (s: string) => (s === "#ia-settings-heading" ? target(500) : null) };
    const { vp, calls } = viewport(400, 844);
    g.window = vp;
    scrollToSidebarSettings();
    assert.deepEqual(calls, [400 + 500 - 44 - 8]);
    // Heading absent: no scroll, no throw.
    g.document = { querySelector: () => null };
    scrollToSidebarSettings();
    assert.deepEqual(calls, [400 + 500 - 44 - 8]);
  } finally {
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
  }
});
