// Hunt 12 coordinator follow-through: Deep-A fixed dead arknetz://
// hrefs in exported lists/tables at the export level and flagged the
// root cause — renderListItem/renderTableCell never received
// rewriteHref. Threaded through the renderer here; the export
// post-process stays as belt-and-braces.
import test from "node:test";
import assert from "node:assert/strict";
import { renderBlock } from "../src/lib/renderer.js";
import type { BlockNode } from "../src/lib/types.js";

const rewrite = (href: string): string =>
  href.startsWith("arknetz://welcome.arknetz/")
    ? `../${href.slice("arknetz://welcome.arknetz/".length)}/`
    : href;

test("list item inline links receive rewriteHref, including nested children", () => {
  const block = {
    type: "list",
    listItems: [
      {
        text: "About",
        runs: [{ text: "About", format: { href: "arknetz://welcome.arknetz/about" } }],
        children: [
          {
            text: "Team",
            runs: [{ text: "Team", format: { href: "arknetz://welcome.arknetz/team" } }],
          },
        ],
      },
    ],
  } as unknown as BlockNode;
  const html = renderBlock(block, { rewriteHref: rewrite });
  assert.ok(html.includes('href="../about/"'), html);
  assert.ok(html.includes('href="../team/"'), html);
  assert.ok(!html.includes("arknetz://"), html);
});

test("table cell inline links receive rewriteHref in header and body", () => {
  const block = {
    type: "table",
    rows: [
      [{ text: "About", runs: [{ text: "About", format: { href: "arknetz://welcome.arknetz/about" } }] }],
      [{ text: "Team", runs: [{ text: "Team", format: { href: "arknetz://welcome.arknetz/team" } }] }],
    ],
  } as unknown as BlockNode;
  const html = renderBlock(block, { rewriteHref: rewrite });
  assert.ok(html.includes('href="../about/"'), html);
  assert.ok(html.includes('href="../team/"'), html);
  assert.ok(!html.includes("arknetz://"), html);
});

test("without rewriteHref, list/table hrefs render unchanged (in-app reader)", () => {
  const block = {
    type: "list",
    listItems: [
      { text: "About", runs: [{ text: "About", format: { href: "arknetz://welcome.arknetz/about" } }] },
    ],
  } as unknown as BlockNode;
  const html = renderBlock(block);
  assert.ok(html.includes('href="arknetz://welcome.arknetz/about"'), html);
});
