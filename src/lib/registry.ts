// ArkNetzWebWeaver — sharded registry resolution.
// Thread turns 1-2, 27-29 + REPO-TOPOLOGY.md: the central registry is split
// into 16 hash shards (arknetz-registry-00..0f) by the first hex digit of
// SHA256(domain), expandable to 256 shards (00-ff) without moving domains.
// The protocol-root manifest is fetched first; if it is unreachable the
// client falls back to the IndexedDB-cached manifest (topology §3).

import {
  CONTACTS_SHARD_COUNT,
  DEFAULT_ROOT_REPO,
  MASTER_GITHUB_USER,
  PROTOCOL_VERSION,
  RAW_GITHUB_BASE,
  REGISTRY_SHARD_COUNT,
  contactsShardRepo,
  protocolRootRawUrl,
  registryShardRepo,
} from "./config.js";
import { assertRawReadUrl, CachedFetcher } from "./cache.js";
import { DEFAULT_ROOT_ID, defaultRootRegistry, type RootRegistry } from "./roots.js";
import type { NetworkFetch } from "./network/backends.js";
import {
  WAYBACK_BASE,
  fetchWithWaybackFailover,
  latestSnapshot,
  listSnapshots,
  snapshotDisplayDate,
} from "./network/wayback.js";
import { decompressJson } from "./zstd.js";
import { friendlyErrorMessage } from "./friendly-error.js";
import type { ProtocolManifest, RegistryEntry, SiteDocument } from "./types.js";
import {
  DEFAULT_DIRECTORY_CATEGORIES,
  isValidDirectoryCategory,
  isValidDomain,
} from "./types.js";

export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** First hex digit of SHA256(domain). Pure function — the shard key. */
export async function shardForDomain(domain: string): Promise<string> {
  const hex = await sha256Hex(domain.toLowerCase());
  return hex[0] as string;
}

export async function registryShardUrl(domain: string): Promise<string> {
  const shard = await shardForDomain(domain);
  const repo = registryShardRepo(shard);
  return `${RAW_GITHUB_BASE}/${MASTER_GITHUB_USER}/${repo}/main/registry.json`;
}

/** The shard URL for a domain under one root's manifest: the manifest
 *  names the shard repos and the master account that owns them, so a
 *  peer root's shards live under the peer's account, not the main
 *  account's. For the primary's default manifest this is byte-identical
 *  to registryShardUrl(). */
export async function registryShardUrlForRoot(
  manifest: ProtocolManifest,
  domain: string,
): Promise<string> {
  const shard = await shardForDomain(domain);
  const repo = manifest.registryShards[parseInt(shard, 16)];
  if (!repo) throw new Error(`manifest lists no shard for domain ${domain}`);
  return `${RAW_GITHUB_BASE}/${manifest.masterGithubUser}/${repo}/main/registry.json`;
}

/** The Zstd form of a per-root shard URL. */
export async function registryShardZstUrlForRoot(
  manifest: ProtocolManifest,
  domain: string,
): Promise<string> {
  return (await registryShardUrlForRoot(manifest, domain)).replace(/\.json$/, ".json.zst");
}

/** The Zstd form of a shard: registry.json.zst. Readers try this
 *  first and fall back to plain registry.json on 404. */
export async function registryShardZstUrl(domain: string): Promise<string> {
  return (await registryShardUrl(domain)).replace(/\.json$/, ".json.zst");
}

export async function contactsShardUrl(address: string): Promise<string> {
  const hex = await sha256Hex(address.toLowerCase());
  const shard = hex[0] as string;
  const repo = contactsShardRepo(shard);
  return `${RAW_GITHUB_BASE}/${MASTER_GITHUB_USER}/${repo}/main/contacts.json`;
}

export function siteRawUrl(entry: RegistryEntry): string {
  // backend is "gh:<owner>/<repo>" — the site repo, e.g.
  // gh:alice/arknetz-site-computers-edu. Mirrors are tried by the caller.
  const m = /^gh:([^/]+)\/([^/]+)$/.exec(entry.backend);
  if (!m) throw new Error(`unsupported backend "${entry.backend}" — only gh: is wired in the shell`);
  return `${RAW_GITHUB_BASE}/${m[1]}/${m[2]}/main/site.json`;
}

/** The Zstd form of a site document: site.json.zst. Readers try this
 *  first and fall back to plain site.json on 404. */
export function siteZstUrl(entry: RegistryEntry): string {
  return siteRawUrl(entry).replace(/\.json$/, ".json.zst");
}

export function parseRegistryEntry(raw: unknown): RegistryEntry {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("registry entry is not an object");
  }
  const e = raw as Record<string, unknown>;
  if (typeof e.domain !== "string" || !isValidDomain(e.domain)) {
    throw new Error(`registry entry has an invalid domain: ${String(e.domain)}`);
  }
  if (typeof e.backend !== "string" || !e.backend.startsWith("gh:")) {
    throw new Error(`registry entry for ${e.domain} has an invalid backend: ${String(e.backend)}`);
  }
  if (typeof e.shard !== "string" || !/^[0-9a-f]$/.test(e.shard)) {
    throw new Error(`registry entry for ${e.domain} has an invalid shard: ${String(e.shard)}`);
  }
  if (typeof e.owner !== "string" || e.owner.length === 0) {
    throw new Error(`registry entry for ${e.domain} has no owner`);
  }
  return {
    domain: e.domain,
    backend: e.backend,
    mirrors: Array.isArray(e.mirrors) ? (e.mirrors as string[]) : undefined,
    shard: e.shard,
    owner: e.owner,
    updated: typeof e.updated === "number" ? e.updated : undefined,
  };
}

/** Parse a whole shard file: { "domain": RegistryEntry, ... } or
 *  { entries: RegistryEntry[] }. Unknown fields are ignored; a bad entry
 *  throws with the domain in the message so a corrupt shard is loud. */
export function parseRegistryShard(raw: unknown): Map<string, RegistryEntry> {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("registry shard is not an object");
  }
  const out = new Map<string, RegistryEntry>();
  const obj = raw as Record<string, unknown>;
  const list: unknown[] = Array.isArray(obj.entries)
    ? obj.entries
    : Object.values(obj);
  for (const item of list) {
    const entry = parseRegistryEntry(item);
    out.set(entry.domain, entry);
  }
  return out;
}

export function parseSiteDocument(raw: unknown): SiteDocument {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("site document is not an object");
  }
  const s = raw as Record<string, unknown>;
  if (typeof s.domain !== "string" || !isValidDomain(s.domain)) {
    throw new Error(`site document has an invalid domain: ${String(s.domain)}`);
  }
  if (typeof s.title !== "string" || s.title.length === 0) {
    throw new Error(`site document for ${s.domain} has no title`);
  }
  if (!Array.isArray(s.blocks)) {
    throw new Error(`site document for ${s.domain} has no blocks array`);
  }
  return s as unknown as SiteDocument;
}

export function parseManifest(raw: unknown): ProtocolManifest {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("protocol manifest is not an object");
  }
  const m = raw as Record<string, unknown>;
  if (typeof m.protocolVersion !== "string") throw new Error("manifest has no protocolVersion");
  if (typeof m.masterGithubUser !== "string") throw new Error("manifest has no masterGithubUser");
  if (!Array.isArray(m.registryShards) || m.registryShards.length !== REGISTRY_SHARD_COUNT) {
    throw new Error(`manifest must list ${REGISTRY_SHARD_COUNT} registry shards`);
  }
  if (!Array.isArray(m.contactsShards) || m.contactsShards.length !== CONTACTS_SHARD_COUNT) {
    throw new Error(`manifest must list ${CONTACTS_SHARD_COUNT} contacts shards`);
  }
  // rootId (hunt 9, multi-root peering): optional — old manifests omit
  // it and are accepted as the primary only. When present it must be a
  // string, so a malformed manifest fails loudly at parse time.
  let rootId: string | undefined;
  if (m.rootId !== undefined) {
    if (typeof m.rootId !== "string" || m.rootId.length === 0) {
      throw new Error("manifest has an invalid rootId field — it must be a non-empty string");
    }
    rootId = m.rootId;
  }
  // directoryCategories (fix round 3, item 4): optional — an old
  // manifest without the field falls back to the documented default
  // in search. When present it must be a non-empty array of valid
  // slugs, so a half-published category list fails loudly at parse
  // time instead of silently shrinking search.
  let directoryCategories: string[] | undefined;
  if (m.directoryCategories !== undefined) {
    if (
      !Array.isArray(m.directoryCategories) ||
      m.directoryCategories.length === 0 ||
      !m.directoryCategories.every(
        (c) => typeof c === "string" && isValidDirectoryCategory(c),
      )
    ) {
      throw new Error(
        "manifest has an invalid directoryCategories field — it must be a non-empty array of lowercase category slugs",
      );
    }
    directoryCategories = [...(m.directoryCategories as string[])];
  }
  return {
    protocolVersion: m.protocolVersion,
    defaultRootRepo:
      typeof m.defaultRootRepo === "string" ? m.defaultRootRepo : DEFAULT_ROOT_REPO,
    masterGithubUser: m.masterGithubUser,
    registryShards: m.registryShards as string[],
    contactsShards: m.contactsShards as string[],
    mirrors: Array.isArray(m.mirrors) ? (m.mirrors as string[]) : undefined,
    directoryCategories,
    ...(rootId !== undefined ? { rootId } : {}),
  };
}

/** Numeric dotted-version compare: <0 when a < b, 0 when equal, >0
 *  when a > b. "0.1.0" vs "0.2.0" → -1; "0.1" vs "0.1.0" → 0. */
export function compareProtocolVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => Number(x) || 0);
  const pb = b.split(".").map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function defaultManifest(): ProtocolManifest {
  const shards = Array.from({ length: REGISTRY_SHARD_COUNT }, (_, i) =>
    registryShardRepo(i.toString(16)),
  );
  return {
    protocolVersion: "0.1.0",
    defaultRootRepo: DEFAULT_ROOT_REPO,
    masterGithubUser: MASTER_GITHUB_USER,
    rootId: DEFAULT_ROOT_ID,
    registryShards: shards,
    contactsShards: Array.from({ length: CONTACTS_SHARD_COUNT }, (_, i) =>
      contactsShardRepo(i.toString(16)),
    ),
    // The protocol root publishes the category list: a new category
    // appears in search as soon as the manifest names it. This
    // built-in default publishes the documented default list.
    directoryCategories: [...DEFAULT_DIRECTORY_CATEGORIES],
  };
}

/** One recorded step of a multi-root resolution, for the diagnostics
 *  view. Outcomes:
 *  - "hit": this root resolved the domain (or its manifest fetched).
 *  - "miss": the root's shard fetched but holds no entry for the domain.
 *  - "manifest-fallback": the primary's manifest was unreachable, so
 *    the built-in default manifest stands in (today's behaviour).
 *  - "skipped-unreachable": a peer root (or its shard) could not be
 *    fetched — peers are best-effort, skipped not fatal.
 *  - "skipped-no-root-id" / "skipped-root-id-mismatch": a peer
 *    manifest that does not identify itself, or names another root.
 *  - "skipped-newer-protocol": a peer manifest with a protocolVersion
 *    newer than this client understands.
 *  - "skipped-invalid-manifest": a peer manifest that does not parse.
 *  - "superseded-by-primary" / "superseded-by-peer": the root also
 *    claims the domain, but an earlier root's entry wins.
 *  - "corrupt": a shard that downloaded but failed to decompress/parse,
 *    or an entry whose shard disagrees with SHA256(domain).
 *  - "wayback-hit" / "wayback-miss": the Wayback tail (step 4). */
export type ResolveAttemptOutcome =
  | "hit"
  | "miss"
  | "manifest-fallback"
  | "skipped-unreachable"
  | "skipped-no-root-id"
  | "skipped-root-id-mismatch"
  | "skipped-newer-protocol"
  | "skipped-invalid-manifest"
  | "superseded-by-primary"
  | "superseded-by-peer"
  | "corrupt"
  | "wayback-hit"
  | "wayback-miss";

export interface ResolveAttempt {
  rootId: string;
  rootRepo: string;
  kind: "manifest" | "shard" | "wayback";
  outcome: ResolveAttemptOutcome;
  detail?: string;
}

/** A resolved domain, with where the answer came from. `resolve()`
 *  returns only the entry; `resolveDetailed()` returns this. */
export interface ResolvedEntry {
  entry: RegistryEntry;
  /** Client-local id of the root the entry came from ("wayback" when
   *  the answer is an archived snapshot). */
  viaRootId: string;
  /** Repo of that root, or "" for a Wayback answer. */
  viaRepo: string;
  /** Display label of that root ("Wayback Machine snapshot" for one). */
  viaLabel: string;
  viaKind: "root" | "wayback";
  /** Present only for a Wayback answer: the snapshot the entry came
   *  from, so the UI can label it as archived content with its date —
   *  never as a live registration. */
  snapshot?: { timestamp: string; displayDate: string; url: string };
  /** Every root tried, in order, with what happened. */
  attempts: ResolveAttempt[];
  /** Other roots that also claim this domain (their entries lose).
   *  Empty when no other root claims it. */
  conflicts: Array<{ rootId: string; repo: string; label: string }>;
}

export interface LoadedSite extends ResolvedEntry {
  site: SiteDocument;
  /** Present only when the site document itself came from a Wayback
   *  Machine snapshot because every live backend failed (hunt 10,
   *  site-doc-level failover): the registration may be live, but the
   *  site repo is deleted/unreachable, so the reader must label the
   *  page as an archived copy with this snapshot date — never as the
   *  live site. Absent when the live site loaded. */
  siteSnapshot?: { timestamp: string; displayDate: string; url: string };
}

/** A shard that downloaded but is unusable: it fails to decompress or
 *  parse, or an entry's `shard` disagrees with SHA256(domain). A
 *  corrupt shard throws — it must NOT fall through to a peer. */
export class CorruptShardError extends Error {
  constructor(
    public readonly rootId: string,
    message: string,
  ) {
    super(message);
    this.name = "CorruptShardError";
  }
}

type ShardLookup =
  | { status: "hit"; entry: RegistryEntry }
  | { status: "miss" }
  | { status: "unreachable"; detail: string };

export interface RegistryResolverOptions {
  /** The roots to resolve against, in fallback order (first = primary).
   *  A function is re-read on every resolution, so the shell can swap
   *  the list live from Settings. Defaults to the single default root,
   *  so a resolver built with no options behaves exactly as before. */
  roots?: RootRegistry[] | (() => RootRegistry[]);
  /** Fetch for Wayback CDX lookups (step 4). Defaults to an adapter
   *  over the CachedFetcher's text fetch; the shell passes the real
   *  `waybackFetch` (Tauri Rust command — web.archive.org sends no
   *  CORS headers, so a plain window.fetch is blocked in the WebView).
   *  Tests pass a mock. */
  waybackFetch?: NetworkFetch;
}

export class RegistryResolver {
  private rootsSource: RootRegistry[] | (() => RootRegistry[]);
  private readonly waybackFetchOpt?: NetworkFetch;

  constructor(
    private readonly fetcher: CachedFetcher,
    opts?: RegistryResolverOptions,
  ) {
    this.rootsSource = opts?.roots ?? [defaultRootRegistry()];
    this.waybackFetchOpt = opts?.waybackFetch;
  }

  /** Replace the roots list (Settings changes). The next resolution
   *  uses the new list. */
  setRoots(roots: RootRegistry[]): void {
    this.rootsSource = roots;
  }

  /** The roots this resolver consults, in fallback order. An empty
   *  list can never be stored (removing the last root is refused), but
   *  a caller-built empty list falls back to the default root rather
   *  than resolving against nothing. The first entry is the primary. */
  private currentRoots(): RootRegistry[] {
    const roots =
      typeof this.rootsSource === "function" ? this.rootsSource() : this.rootsSource;
    return roots.length > 0 ? roots : [defaultRootRegistry()];
  }

  /** Fetch the protocol-root manifest; on any failure fall back to the
   *  built-in default (same shard list, same master) so resolution still
   *  works offline. The caller can tell it is a fallback because
   *  `fromManifest` is false. */
  async manifest(): Promise<{ manifest: ProtocolManifest; fromManifest: boolean }> {
    const url = protocolRootRawUrl();
    try {
      assertRawReadUrl(url);
      const res = await this.fetcher.fetch(url);
      return { manifest: parseManifest(JSON.parse(res.body)), fromManifest: true };
    } catch {
      return { manifest: defaultManifest(), fromManifest: false };
    }
  }

  /** Look up one domain's entry in one root's shard (from that root's
   *  manifest). Tries registry.json.zst first, plain registry.json on
   *  404. A .zst that downloads but fails to decompress/parse, or an
   *  entry whose `shard` disagrees with SHA256(domain), is a corrupt
   *  shard and throws CorruptShardError — it does NOT silently fall
   *  back to the plain file, and the caller must NOT fall through to a
   *  peer on it. A shard that cannot be fetched at all (network/404 on
   *  both forms) is "miss" / "unreachable", not corruption. */
  private async lookupShardInRoot(
    root: RootRegistry,
    manifest: ProtocolManifest,
    domain: string,
    shardHex: string,
  ): Promise<ShardLookup> {
    const corrupt = (detail: string): CorruptShardError =>
      new CorruptShardError(root.id, `corrupt shard in root "${root.repo}": ${detail}`);
    const zstUrl = await registryShardZstUrlForRoot(manifest, domain);
    assertRawReadUrl(zstUrl);
    let bytes: Uint8Array | null;
    try {
      bytes = (await this.fetcher.fetchBytes(zstUrl)).bytes;
    } catch (err) {
      return {
        status: "unreachable",
        detail: friendlyErrorMessage(err, `the ${root.label} registry`),
      };
    }
    let shard: Map<string, RegistryEntry>;
    if (bytes) {
      try {
        shard = parseRegistryShard(await decompressJson(bytes));
      } catch (err) {
        throw corrupt(
          `the shard for ${domain} downloads but does not decompress/parse (${friendlyErrorMessage(err, "that registry shard")})`,
        );
      }
    } else {
      const url = await registryShardUrlForRoot(manifest, domain);
      assertRawReadUrl(url);
      let res;
      try {
        res = await this.fetcher.fetch(url);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // A plain shard that 404s means the root has no shard for this
        // domain — a miss, not an error. Any other fetch failure is
        // "unreachable" so the caller can try the next root.
        if (/HTTP 404/.test(msg)) return { status: "miss" };
        return {
          status: "unreachable",
          detail: friendlyErrorMessage(err, `the ${root.label} registry`),
        };
      }
      try {
        shard = parseRegistryShard(JSON.parse(res.body));
      } catch (err) {
        throw corrupt(
          `the shard for ${domain} downloads but does not parse (${friendlyErrorMessage(err, "that registry shard")})`,
        );
      }
    }
    const entry = shard.get(domain.toLowerCase());
    if (!entry) return { status: "miss" };
    if (entry.shard !== shardHex) {
      throw corrupt(
        `registry entry for ${domain} is in the wrong shard: entry says ${entry.shard}, SHA256 says ${shardHex}`,
      );
    }
    return { status: "hit", entry };
  }

  /** Default Wayback fetch: the CachedFetcher's text fetch, adapted to
   *  the NetworkFetch shape listSnapshots needs. The shell overrides
   *  this with the Tauri-aware waybackFetch (CORS). */
  private async adapterWaybackFetch(
    url: string,
  ): Promise<{ status: number; headers: { get: (name: string) => string | null }; text: () => Promise<string> }> {
    const res = await this.fetcher.fetch(url);
    return {
      status: res.status,
      headers: { get: (_name: string) => null },
      text: async () => res.body,
    };
  }

  /** Wayback tail (design §3 step 3, §6 step 4): the documented last
   *  resort, only when no root resolves the domain. The existing Time
   *  Machine path (CDX lookup, latest preserved snapshot) is run
   *  against the PRIMARY root's shard URLs — .zst first, then plain.
   *  A snapshot that holds a valid entry for the domain resolves it,
   *  labelled as archived content with its snapshot date. Returns null
   *  when Wayback has nothing (the caller then throws "not
   *  registered"); a snapshot shard that is corrupt throws
   *  CorruptShardError, like any corrupt shard. */
  private async tryWaybackTail(
    domain: string,
    shardHex: string,
    primary: RootRegistry,
    primaryManifest: ProtocolManifest,
    attempts: ResolveAttempt[],
  ): Promise<ResolvedEntry | null> {
    const fetchFn: NetworkFetch =
      this.waybackFetchOpt ?? ((url, init) => this.adapterWaybackFetch(url));
    const targets: Array<{ url: string; zst: boolean }> = [
      { url: await registryShardZstUrlForRoot(primaryManifest, domain), zst: true },
      { url: await registryShardUrlForRoot(primaryManifest, domain), zst: false },
    ];
    for (const { url, zst } of targets) {
      let snapshots;
      try {
        snapshots = await listSnapshots(url, fetchFn);
      } catch (err) {
        attempts.push({
          rootId: "wayback",
          rootRepo: "",
          kind: "wayback",
          outcome: "wayback-miss",
          detail: `CDX lookup for ${url} failed: ${friendlyErrorMessage(err, "archive.org")}`,
        });
        continue;
      }
      const snapshot = latestSnapshot(snapshots);
      if (!snapshot) {
        attempts.push({
          rootId: "wayback",
          rootRepo: "",
          kind: "wayback",
          outcome: "wayback-miss",
          detail: `no Wayback Machine snapshot exists for ${url}`,
        });
        continue;
      }
      try {
        let shard: Map<string, RegistryEntry>;
        if (zst) {
          const { bytes } = await this.fetcher.fetchBytes(snapshot.idUrl);
          if (!bytes) {
            attempts.push({
              rootId: "wayback",
              rootRepo: "",
              kind: "wayback",
              outcome: "wayback-miss",
              detail: `snapshot ${snapshot.timestamp} of ${url} is no longer readable`,
            });
            continue;
          }
          shard = parseRegistryShard(await decompressJson(bytes));
        } else {
          const res = await this.fetcher.fetch(snapshot.idUrl);
          shard = parseRegistryShard(JSON.parse(res.body));
        }
        const entry = shard.get(domain.toLowerCase());
        if (!entry) {
          attempts.push({
            rootId: "wayback",
            rootRepo: "",
            kind: "wayback",
            outcome: "wayback-miss",
            detail: `snapshot ${snapshot.timestamp} of ${url} holds no entry for ${domain}`,
          });
          continue;
        }
        if (entry.shard !== shardHex) {
          throw new CorruptShardError(
            "wayback",
            `archived registry entry for ${domain} is in the wrong shard: entry says ${entry.shard}, SHA256 says ${shardHex}`,
          );
        }
        attempts.push({
          rootId: "wayback",
          rootRepo: "",
          kind: "wayback",
          outcome: "wayback-hit",
          detail: `snapshot ${snapshotDisplayDate(snapshot)}`,
        });
        return {
          entry,
          viaRootId: "wayback",
          viaRepo: "",
          viaLabel: "Wayback Machine snapshot",
          viaKind: "wayback",
          snapshot: {
            timestamp: snapshot.timestamp,
            displayDate: snapshotDisplayDate(snapshot),
            url: snapshot.waybackUrl,
          },
          attempts,
          conflicts: [],
        };
      } catch (err) {
        if (err instanceof CorruptShardError) {
          attempts.push({
            rootId: "wayback",
            rootRepo: "",
            kind: "wayback",
            outcome: "corrupt",
            detail: friendlyErrorMessage(err, "the archived registry"),
          });
          throw err;
        }
        attempts.push({
          rootId: "wayback",
          rootRepo: "",
          kind: "wayback",
          outcome: "wayback-miss",
          detail: `snapshot ${snapshot.timestamp} of ${url} could not be read: ${friendlyErrorMessage(err, "archive.org")}`,
        });
        continue;
      }
    }
    return null;
  }

  /** Multi-root resolution (design §3, §4). Fallback order per domain:
   *  primary → peers in list order → (step 4) Wayback. The first root
   *  with a valid entry wins; a corrupt shard anywhere throws instead
   *  of falling through to a peer. With `scanConflicts` the resolver
   *  keeps consulting later roots after the winner, so peer claims for
   *  the same domain are recorded as superseded/conflicts (the reader
   *  needs them for the "claimed in two roots" notice); without it the
   *  resolver stops at the first hit — the §3 fast path `resolve()`
   *  keeps. */
  private async resolveInternal(
    domain: string,
    scanConflicts: boolean,
  ): Promise<ResolvedEntry> {
    if (!isValidDomain(domain)) throw new Error(`invalid domain: ${domain}`);
    const roots = this.currentRoots();
    const attempts: ResolveAttempt[] = [];
    const shardHex = await shardForDomain(domain);
    let winner: { entry: RegistryEntry; root: RootRegistry } | null = null;
    const conflicts: ResolvedEntry["conflicts"] = [];
    // The primary root's manifest, for the Wayback tail (the tail looks
    // up the primary root's shard URLs in the archive).
    let primaryManifest: ProtocolManifest | null = null;
    const push = (
      root: RootRegistry,
      kind: ResolveAttempt["kind"],
      outcome: ResolveAttemptOutcome,
      detail?: string,
    ): void => {
      attempts.push({ rootId: root.id, rootRepo: root.repo, kind, outcome, detail });
    };

    for (let i = 0; i < roots.length; i++) {
      const root = roots[i] as RootRegistry;
      const isPrimary = i === 0;
      // --- manifest ---
      let manifest: ProtocolManifest;
      if (isPrimary) {
        // The primary's manifest step. When the primary IS the default
        // root, the built-in default manifest is used with NO live
        // fetch: today's resolve() never fetched the manifest, and the
        // built-in default is the default root's manifest (same shard
        // list, same master) — so single-root behaviour stays exactly
        // as before, and the single-root baseline tests (which pin the
        // fetch pattern) still pass unchanged. The live primary
        // manifest stays available via manifest() for callers that
        // need it. A non-default (fork) primary has an unknown shard
        // layout, so its manifest is fetched; on any failure it falls
        // back to the built-in default, exactly like manifest().
        if (root.repo === DEFAULT_ROOT_REPO) {
          manifest = defaultManifest();
          push(root, "manifest", "hit", "default root — built-in manifest, no live fetch");
        } else {
          try {
            assertRawReadUrl(root.manifestUrl);
            const res = await this.fetcher.fetch(root.manifestUrl);
            manifest = parseManifest(JSON.parse(res.body));
            push(root, "manifest", "hit");
          } catch {
            manifest = defaultManifest();
            push(
              root,
              "manifest",
              "manifest-fallback",
              "primary manifest unreachable — using the built-in default manifest",
            );
          }
        }
      } else {
        // Peers are best-effort: a peer whose manifest does not fetch
        // cleanly is skipped with a recorded attempt, never an error.
        try {
          assertRawReadUrl(root.manifestUrl);
          const res = await this.fetcher.fetch(root.manifestUrl);
          manifest = parseManifest(JSON.parse(res.body));
        } catch (err) {
          push(
            root,
            "manifest",
            "skipped-unreachable",
            friendlyErrorMessage(err, `the ${root.label} registry`),
          );
          continue;
        }
        push(root, "manifest", "hit");
        // A peer manifest without rootId is rejected — peers must
        // identify themselves. A manifest naming a different root is
        // rejected, not silently adopted.
        if (manifest.rootId === undefined) {
          push(
            root,
            "manifest",
            "skipped-no-root-id",
            "peer manifest has no rootId — peers must identify themselves",
          );
          continue;
        }
        if (manifest.rootId !== root.id) {
          push(
            root,
            "manifest",
            "skipped-root-id-mismatch",
            `peer manifest names root "${manifest.rootId}", not "${root.id}"`,
          );
          continue;
        }
        // A peer manifest with a newer protocolVersion than the client
        // understands is skipped — a peer must not upgrade the
        // client's protocol by existing. Older versions resolve
        // normally; version only gates features, never identity.
        if (compareProtocolVersions(manifest.protocolVersion, PROTOCOL_VERSION) > 0) {
          push(
            root,
            "manifest",
            "skipped-newer-protocol",
            `peer protocolVersion ${manifest.protocolVersion} is newer than this client understands (${PROTOCOL_VERSION})`,
          );
          continue;
        }
      }
      // --- shard ---
      if (isPrimary) primaryManifest = manifest;
      let lookup: ShardLookup;
      try {
        lookup = await this.lookupShardInRoot(root, manifest, domain, shardHex);
      } catch (err) {
        if (err instanceof CorruptShardError) {
          push(root, "shard", "corrupt", friendlyErrorMessage(err, `the ${root.label} registry`));
          // A corrupt shard is a loud failure, not a quiet peer answer.
          // Before a winner exists it throws and no peer is consulted.
          // During the conflict scan the winner already stands, so a
          // corrupt later root is recorded in the attempt list instead
          // of failing a resolution that already has its answer.
          if (winner) continue;
          throw err;
        }
        throw err;
      }
      if (lookup.status === "unreachable") {
        push(root, "shard", "skipped-unreachable", lookup.detail);
        continue;
      }
      if (lookup.status === "miss") {
        push(root, "shard", "miss");
        continue;
      }
      if (!winner) {
        winner = { entry: lookup.entry, root };
        push(root, "shard", "hit");
        if (!scanConflicts) break;
      } else {
        // The domain is claimed in two roots: the earlier root wins,
        // the later claim is recorded, never merged or shown as an
        // alternative site.
        conflicts.push({ rootId: root.id, repo: root.repo, label: root.label });
        push(
          root,
          "shard",
          winner.root.primary ? "superseded-by-primary" : "superseded-by-peer",
          `also claims ${domain}; the ${winner.root.primary ? "primary" : "first peer"} root's entry wins`,
        );
      }
    }

    if (!winner) {
      // Wayback as the documented last resort (§3 step 3, §6 step 4):
      // only when no root resolves the domain. A Wayback answer comes
      // back labelled as archived content with its snapshot date.
      const primary = roots[0] as RootRegistry;
      if (primary && primaryManifest) {
        const archived = await this.tryWaybackTail(
          domain,
          shardHex,
          primary,
          primaryManifest,
          attempts,
        );
        if (archived) return archived;
      }
      throw new Error(
        `domain not registered: ${domain} (tried ${roots.length} root${roots.length === 1 ? "" : "s"}: ${attempts.map((a) => `${a.rootId}/${a.kind}=${a.outcome}`).join(", ")})`,
      );
    }
    return {
      entry: winner.entry,
      viaRootId: winner.root.id,
      viaRepo: winner.root.repo,
      viaLabel: winner.root.label,
      viaKind: "root",
      attempts,
      conflicts,
    };
  }

  /** Resolve a domain to its RegistryEntry. Fast path (§3): the
   *  primary root first, then peers in list order; the first valid
   *  entry wins and later roots are not consulted. A shard that
   *  downloads but fails to decompress, or an entry whose `shard`
   *  disagrees with SHA256(domain), throws — it must NOT fall through
   *  to a peer. With a single root this is exactly today's path. */
  async resolve(domain: string): Promise<RegistryEntry> {
    return (await this.resolveInternal(domain, false)).entry;
  }

  /** Resolve with the full story: which root answered, every root
   *  tried, and any other roots that claim the same domain. Consults
   *  all roots even after the winner, so conflicts are visible; the
   *  answer is still the first root's entry. */
  async resolveDetailed(domain: string): Promise<ResolvedEntry> {
    return this.resolveInternal(domain, true);
  }

  /** Resolve + fetch the site document, trying mirrors in order.
   *  Tries site.json.zst first, plain site.json on 404, per backend.
   *  Only when every live backend genuinely fails does the site-doc
   *  Wayback failover run (hunt 10): a domain can resolve — even from
   *  an archived shard — while its site repo is deleted, and then the
   *  archived site document is served instead of a dead end. The
   *  archive never masks a live site: it is consulted last, after the
   *  live fetches have all failed. */
  async loadSite(domain: string): Promise<SiteDocument> {
    const entry = await this.resolve(domain);
    return (await this.loadSiteFromEntry(entry)).site;
  }

  /** loadSite with the resolution story attached (which root answered,
   *  attempts, conflicts) for the reader's attribution + diagnostics.
   *  When the site document came from the archive, `siteSnapshot`
   *  carries the snapshot so the reader labels it as an archived copy. */
  async loadSiteDetailed(domain: string): Promise<LoadedSite> {
    const resolved = await this.resolveDetailed(domain);
    const { site, siteSnapshot } = await this.loadSiteFromEntry(resolved.entry);
    return { ...resolved, site, ...(siteSnapshot ? { siteSnapshot } : {}) };
  }

  private async loadSiteFromEntry(
    entry: RegistryEntry,
  ): Promise<{ site: SiteDocument; siteSnapshot?: LoadedSite["siteSnapshot"] }> {
    const backends = [entry.backend, ...(entry.mirrors ?? [])];
    // Hunt 11: the archived-doc path already refused a document for a
    // different domain, but the live path served one as this site —
    // a wrong/hijacked backend or mirror repo could put someone
    // else's page under this domain, labelled live. A domain
    // mismatch is a backend failure: next mirror, then the archive.
    const checkedSite = (raw: unknown): SiteDocument => {
      const site = parseSiteDocument(raw);
      if (site.domain.toLowerCase() !== entry.domain.toLowerCase()) {
        throw new Error(
          `site document is for ${site.domain}, not ${entry.domain} — refusing it`,
        );
      }
      return site;
    };
    for (const backend of backends) {
      try {
        const zstUrl = siteZstUrl({ ...entry, backend });
        assertRawReadUrl(zstUrl);
        const zst = await this.fetcher.fetchBytes(zstUrl);
        if (zst.bytes) {
          return { site: checkedSite(await decompressJson(zst.bytes)) };
        }
        const url = siteRawUrl({ ...entry, backend });
        assertRawReadUrl(url);
        const res = await this.fetcher.fetch(url);
        return { site: checkedSite(JSON.parse(res.body)) };
      } catch {
        // This backend failed; try the next mirror, then the archive.
      }
    }
    // Every live backend failed. Site-doc-level Wayback failover
    // (hunt 10): fetchWithWaybackFailover re-checks the primary URL
    // and, on failure, serves the latest preserved snapshot. The
    // .zst form is tried before the plain form, per backend, matching
    // the live order. A snapshot body is text, which mangles .zst
    // bytes, so an archived .zst is re-fetched as bytes from the
    // snapshot's id_ URL (the same pattern as the shard tail above)
    // and decompressed from those bytes.
    const failoverFetch: NetworkFetch = (url, init) =>
      url.startsWith(WAYBACK_BASE) && this.waybackFetchOpt
        ? this.waybackFetchOpt(url, init)
        : this.adapterWaybackFetch(url);
    for (const backend of backends) {
      const targets: Array<{ url: string; zst: boolean }> = [
        { url: siteZstUrl({ ...entry, backend }), zst: true },
        { url: siteRawUrl({ ...entry, backend }), zst: false },
      ];
      for (const { url, zst } of targets) {
        try {
          assertRawReadUrl(url);
          const result = await fetchWithWaybackFailover(url, failoverFetch);
          if (!result.fromWayback) {
            // The primary answered after all (e.g. a cached plain
            // copy). Only the plain form is usable as text; the live
            // .zst bytes path above already had its chance.
            if (!zst) return { site: checkedSite(JSON.parse(result.body)) };
            continue;
          }
          const snapshot = result.snapshot;
          if (!snapshot) continue;
          let site: SiteDocument;
          if (zst) {
            const { bytes } = await this.fetcher.fetchBytes(snapshot.idUrl);
            if (!bytes) continue;
            site = parseSiteDocument(await decompressJson(bytes));
          } else {
            site = parseSiteDocument(JSON.parse(result.body));
          }
          if (site.domain.toLowerCase() !== entry.domain.toLowerCase()) continue;
          return {
            site,
            siteSnapshot: {
              timestamp: snapshot.timestamp,
              displayDate: snapshotDisplayDate(snapshot),
              url: snapshot.waybackUrl,
            },
          };
        } catch {
          // No usable archived copy for this form/backend; keep trying.
        }
      }
    }
    throw new Error(
      `Could not load ${entry.domain}: the live site could not be reached, and no archived copy is available either. Check your connection and try again.`,
    );
  }
}
