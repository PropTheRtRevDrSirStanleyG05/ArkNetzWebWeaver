# Multi-root peering — design (hunt 7) — BUILT in hunt 9

Date: 2026-11-28. Status: **BUILT in bug hunt 9 (2026-12-05, local
commits only, not pushed yet)** — steps 1–4 all landed and green
(953 tests pass): root-list storage + migration + Settings UI
(`src/lib/roots.ts`, `src/lib/network/roots-ui.ts`), multi-root
`RegistryResolver` (`src/lib/registry.ts`, `resolveDetailed()` /
`loadSiteDetailed()`), conflict rules + "Resolved via …" attribution
+ attempt diagnostics, Wayback tail. The 3 single-root baseline
tests still pass unchanged. Remaining for a later round:
site-doc-level Wayback failover in `loadSite`
(`fetchWithWaybackFailover` exists but is unwired — a domain resolved
from an archived shard may still fail fetching its deleted site repo);
live-browser verification of the Settings panel and reader notes;
live peer-root resolution against a real community registry.

Background: PROTOCOL.md §10.4 already sketches a configurable root
plus "Root Registries" in Settings (primary default + optional
secondary community registries) and leaves the peering boundary open:
a fork's users connect to Stanley's sites, but his Root Master
authority does not extend into a fork's own registry. This design
settles that boundary and the resolver mechanics around it.

## 1. Where the single root lives today (do not change yet)

- `DEFAULT_ROOT_REPO = "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root"`
  (`src/lib/config.ts:10`). `protocolRootRawUrl()` (`config.ts:50`)
  builds the manifest URL from it — every shard URL is derived from
  the same root (`registryShardUrl()` in `src/lib/registry.ts`, shard
  repos `arknetz-registry-00…0f` under the master account).
- `RegistryResolver` (`src/lib/registry.ts`): `manifest()` fetches
  the protocol-root manifest and falls back to the built-in
  `defaultManifest()` when the root is unreachable; `resolve(domain)`
  fetches that domain's hash shard (`.json.zst` first, plain `.json`
  on 404) and verifies the entry's `shard` field against
  `SHA256(domain)`; `loadSite(domain)` tries the entry's `backend`
  then its `mirrors`, in order.
- There is no list of roots anywhere, no per-root identity, and no
  fallback between roots: if the primary root is down, resolution
  falls back only to the cached/default manifest, never to another
  registry. A fork today points its primary at its own registry and
  may keep the main one as a secondary only in the Settings copy —
  there is no code behind that sentence.

## 2. Root registry shape

A root is one registry, named and identified by its manifest. The
client keeps an ordered list; the first entry is the primary.

```jsonc
// Stored in the app settings (IndexedDB, alongside the other
// settings — never in a site repo, never fetched from a root).
{
  "version": "1",
  "roots": [
    {
      "id": "stanbeyond-main",
      "repo": "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root",
      "manifestUrl": "https://raw.githubusercontent.com/PropTheRtRevDrSirStanleyG05/arknetz-protocol-root/main/manifest.json",
      "masterGithubUser": "PropTheRtRevDrSirStanleyG05",
      "label": "Stanley / main root",
      "primary": true
    },
    {
      "id": "community-alt",
      "repo": "community/alt-root",
      "manifestUrl": "https://raw.githubusercontent.com/community/alt-root/main/manifest.json",
      "masterGithubUser": "community",
      "label": "Community alt root",
      "primary": false
    }
  ]
}
```

Rules:

- `id` is a client-local slug (`/^[a-z0-9]+(-[a-z0-9]+)*$/`, same
  rule as directory category slugs) — it is never trusted as an
  identity; the manifest is.
- `manifestUrl` must be an `https://raw.githubusercontent.com/`
  read URL (same `assertRawReadUrl` gate the resolver already
  applies). No other hosts: a root that cannot be read from a plain
  raw URL cannot be a root.
- Exactly one root has `primary: true`. The default list is one
  entry — the current `DEFAULT_ROOT_REPO` — so a fresh install
  behaves byte-for-byte like today.
- A root's manifest keeps today's shape (`protocolVersion`,
  `defaultRootRepo`, `masterGithubUser`, `registryShards`,
  `contactsShards`, `mirrors`, `directoryCategories`) plus one new
  optional field, `rootId`, echoed back so a fetched manifest can
  be checked against the root that was asked for (a manifest that
  names a different root is rejected, not silently adopted).
- Roots are added/removed only by the user in Settings, never by a
  site, a link, or a fetched manifest. Removing the primary
  promotes the next root in list order and says so in the UI.
  Removing the last root is refused — the client always has a
  primary, even if it is unreachable.

## 3. Resolver fallback order

For `resolve(domain)` and `loadSite(domain)`, per domain:

1. **Primary root.** Exactly today's path: manifest (or its cached
   / default fallback), then the domain's hash shard from the
   primary's shard repos, `.zst` first, plain on 404.
2. **Peer roots, in list order.** Only when the primary does NOT
   resolve the domain — i.e. the shard fetch fails (network/404) or
   the entry is absent — and only when the peer root's manifest
   fetched cleanly. Each peer is tried the same way (its own
   manifest, then its own shard for that domain). The first peer
   that returns a valid entry wins; later peers are not consulted.
3. **Wayback.** Only when no root resolves the domain: the existing
   Time Machine path (CDX lookup, latest preserved snapshot) is the
   last resort, exactly as the Wayback panel does today. A Wayback
   hit is labelled as archived content with its snapshot date —
   never presented as a live registration.

What does NOT fall through:

- A shard that downloads but fails to decompress, or an entry whose
  `shard` field disagrees with `SHA256(domain)`, is a corrupt shard
  and throws — today it does not fall back to the plain file, and
  under multi-root it must not fall through to a peer either. A
  corrupt primary is a loud failure, not a quiet peer answer.
- A peer root that is unreachable (manifest fetch fails) is skipped
  with a recorded attempt, not an error: peers are best-effort.
  The resolution result carries the attempt list so the UI can say
  which roots were tried.
- The primary is never skipped because a peer answered faster.
  Peer answers are only consulted after the primary has answered
  "not here" or failed outright.

## 4. Conflict rules — when roots disagree

Disagreement is expected: two roots may both claim `computers.edu`.

- **Primary wins, always.** If the primary root has a valid entry
  for the domain, that entry is the answer. Peer entries for the
  same domain are ignored (recorded in the attempt list as
  "superseded by primary", visible in diagnostics, never shown as
  the site).
- **First peer wins among peers.** If the primary has nothing and
  two peers disagree, the earliest peer in list order wins. List
  order is user-controlled in Settings, so the user — not the
  network — decides which community root they trust more.
- **Same domain, different owner.** The losing entry is never
  merged, mixed, or shown as an alternative site. The resolver
  returns one backend; the UI shows which root it came from
  ("Resolved via community-alt root") so a surprising answer is
  attributable.
- **Manifest version.** A peer manifest with a newer
  `protocolVersion` than the client understands is skipped (recorded
  as such) — a peer must not upgrade the client's protocol by
  existing. A peer manifest with an older version resolves normally;
  version only gates features, never identity.
- **Root Master authority is per-root.** This settles the §10.4 open
  question: a fork's Root Master governs only its own registry. A
  registrar/moderation patch from root A never applies to a site
  resolved via root B, and a root-master patch from a peer root is
  scoped to that root's entries. Cross-root moderation is out of
  scope for the build (a root that wants the main root's moderation
  must mirror its moderation file explicitly, as data, not as
  authority).

## 5. Migration path from single root

1. **Settings shape (v1).** The existing single-root setting
   (the configured root repo string, defaulting to
   `DEFAULT_ROOT_REPO`) migrates on first launch to a one-entry
   roots list with that repo as primary. No user action; the
   migration is logged and reversible by deleting the new list
   (which restores the single default root).
2. **Manifest compatibility.** Old manifests (no `rootId`) are
   accepted as the primary only; a peer manifest without `rootId`
   is rejected — peers must identify themselves. The primary's
   existing manifest needs no change.
3. **Cache compatibility.** The IndexedDB-cached manifest keeps
   working as the primary's offline fallback. Peer manifests are
   cached per root id (`arknetz-manifest-<rootId>`), never mixed
   into the primary's cache slot.
4. **No behaviour change for single-root installs.** With one root
   in the list, the resolver must take exactly today's code path —
   the baseline tests in `tests/registry.test.ts` ("single-root
   baseline") are the gate: they pass unchanged after the build.
   The multi-root tests are added alongside them, not instead of
   them.
5. **Rollout order.** (a) Settings UI + storage + migration;
   (b) resolver with peer fallback + attempt recording;
   (c) "Resolved via …" attribution in the reader + diagnostics;
   (d) conflict surfacing (a domain claimed in two roots shows a
   notice naming both roots, primary still wins). Each step ships
   with its own tests; (b) is not started until (a) is green.

## 6. What the next job builds (scope) — DONE in hunt 9 (see header)

In order, each with tests and a battery gate:

1. Root-list storage + migration (§2, §5.1) + Settings UI
   (add/remove/reorder, primary picker). No resolver change.
2. `RegistryResolver` multi-root: per-root manifests, fallback
   order (§3), attempt recording, corrupt-shard rule (§3).
3. Conflict rules (§4) + "Resolved via …" attribution + a
   diagnostics view of the attempt list.
4. Wayback as the documented last resort (§3.3) — wiring the
   existing Time Machine lookup into the resolver's tail, with its
   archived-content labelling.

Out of scope for that job: cross-root moderation, root
auto-discovery (no fetching a root list from a root), and any
change to the claim flow (claims still file against the primary
root only — a claim against a peer root is a later job, after the
register bot learns to watch more than one root).
