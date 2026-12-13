// ArkNetzWebWeaver — Root Registries list (multi-root peering, hunt 9).
// Pure storage + list operations for the ordered list of registry roots
// the client resolves against (docs/MULTI-ROOT-DESIGN.md §2, §5.1).
// The first entry is the primary; a fresh install has exactly one entry
// — the current DEFAULT_ROOT_REPO — so single-root behaviour is the
// default and works exactly as before.
//
// Roots are added/removed only by the user in Settings, never by a site,
// a link, or a fetched manifest. Removing the last root is refused; the
// client always has a primary, even if it is unreachable.
//
// Licence: MIT. No new dependencies.

import {
  DEFAULT_ROOT_REPO,
  MASTER_GITHUB_USER,
  RAW_GITHUB_BASE,
} from "./config.js";

/** One registry root. `id` is a client-local slug — never trusted as an
 *  identity; the fetched manifest is. */
export interface RootRegistry {
  id: string;
  /** "owner/repo", e.g. "PropTheRtRevDrSirStanleyG05/arknetz-protocol-root". */
  repo: string;
  /** Raw read URL of the root's manifest.json. Must be an
   *  https://raw.githubusercontent.com/ URL (same gate the resolver
   *  applies to every read). */
  manifestUrl: string;
  /** GitHub login that owns the root repo and its shard repos. */
  masterGithubUser: string;
  /** Display label, e.g. "Stanley / main root". */
  label: string;
  primary: boolean;
}

/** Stored shape, version "1". Lives in IndexedDB (arknetz-roots),
 *  never in a site repo, never fetched from a root. */
export interface RootRegistryList {
  version: "1";
  roots: RootRegistry[];
}

/** The default root's client-local id. */
export const DEFAULT_ROOT_ID = "stanbeyond-main";

/** True for a valid root id: lowercase slug segments separated by
 *  single hyphens (same rule as directory category slugs). */
export function isValidRootId(id: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(id);
}

/** True for a "owner/repo" GitHub repo slug. */
export function isValidRootRepo(repo: string): boolean {
  const parts = repo.split("/");
  if (parts.length !== 2) return false;
  const [owner, name] = parts as [string, string];
  return (
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(owner) &&
    /^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(name)
  );
}

/** The manifest URL for a root repo: its manifest.json on main. */
export function manifestUrlForRepo(repo: string): string {
  return `${RAW_GITHUB_BASE}/${repo}/main/manifest.json`;
}

/** Derive a client-local id slug from a repo ("community/alt-root" →
 *  "community-alt-root"). Lowercased; anything that is not a lowercase
 *  letter/digit becomes a hyphen; runs collapse; edges trim. */
export function rootIdForRepo(repo: string): string {
  return repo
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The main root as a RootRegistry (the current DEFAULT_ROOT_REPO). */
export function defaultRootRegistry(): RootRegistry {
  return {
    id: DEFAULT_ROOT_ID,
    repo: DEFAULT_ROOT_REPO,
    manifestUrl: manifestUrlForRepo(DEFAULT_ROOT_REPO),
    masterGithubUser: MASTER_GITHUB_USER,
    label: "Stanley / main root",
    primary: true,
  };
}

/** The default list: one entry — the current DEFAULT_ROOT_REPO — so a
 *  fresh install behaves byte-for-byte like the single-root client. */
export function defaultRootList(): RootRegistryList {
  return { version: "1", roots: [defaultRootRegistry()] };
}

/** Validate one root entry; throws with the exact reason. */
export function parseRootRegistry(raw: unknown): RootRegistry {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("root registry is not an object");
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !isValidRootId(r.id)) {
    throw new Error(`root registry has an invalid id: ${String(r.id)}`);
  }
  if (typeof r.repo !== "string" || !isValidRootRepo(r.repo)) {
    throw new Error(`root registry ${r.id} has an invalid repo: ${String(r.repo)}`);
  }
  if (
    typeof r.manifestUrl !== "string" ||
    !r.manifestUrl.startsWith("https://raw.githubusercontent.com/")
  ) {
    throw new Error(
      `root registry ${r.id} has an invalid manifestUrl — roots are read only from raw.githubusercontent.com: ${String(r.manifestUrl)}`,
    );
  }
  if (
    typeof r.masterGithubUser !== "string" ||
    r.masterGithubUser.length === 0
  ) {
    throw new Error(`root registry ${r.id} has no masterGithubUser`);
  }
  if (typeof r.label !== "string" || r.label.length === 0) {
    throw new Error(`root registry ${r.id} has no label`);
  }
  if (typeof r.primary !== "boolean") {
    throw new Error(`root registry ${r.id} has no primary flag`);
  }
  return {
    id: r.id,
    repo: r.repo,
    manifestUrl: r.manifestUrl,
    masterGithubUser: r.masterGithubUser,
    label: r.label,
    primary: r.primary,
  };
}

/** Validate a whole roots list; throws with the exact reason. Exactly
 *  one root must be primary; ids and repos must be unique. The flagged
 *  primary is normalised to the front: the resolver treats roots[0] as
 *  primary, so a hand-edited stored list with the primary elsewhere
 *  must not diverge from primaryRoot(). Peer order is otherwise kept. */
export function parseRootList(raw: unknown): RootRegistryList {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("root registry list is not an object");
  }
  const l = raw as Record<string, unknown>;
  if (l.version !== "1") {
    throw new Error(
      `root registry list has an unsupported version: ${String(l.version)}`,
    );
  }
  if (!Array.isArray(l.roots) || l.roots.length === 0) {
    throw new Error("root registry list has no roots — the client always has a primary");
  }
  const roots = l.roots.map((r) => parseRootRegistry(r));
  const primaries = roots.filter((r) => r.primary);
  if (primaries.length !== 1) {
    throw new Error(
      `root registry list must have exactly one primary, found ${primaries.length}`,
    );
  }
  const ids = new Set<string>();
  const repos = new Set<string>();
  for (const r of roots) {
    if (ids.has(r.id)) throw new Error(`root registry list has a duplicate id: ${r.id}`);
    if (repos.has(r.repo.toLowerCase())) {
      throw new Error(`root registry list has a duplicate repo: ${r.repo}`);
    }
    ids.add(r.id);
    repos.add(r.repo.toLowerCase());
  }
  const primary = primaries[0] as RootRegistry;
  const ordered = [primary, ...roots.filter((r) => r !== primary)];
  return { version: "1", roots: ordered };
}

/**
 * Migrate whatever is stored (or nothing) to a v1 roots list.
 * - null/undefined (nothing stored, or the list was deleted) → the
 *   default single-root list; deleting the list restores the default.
 * - a bare "owner/repo" string, or an object with a `rootRepo` string
 *   (the legacy single-root setting) → a one-entry list with that repo
 *   as primary.
 * - an object already in v1 shape → validated and returned as-is.
 * - anything else → the default list (never a throw at launch: a bad
 *   stored value must not brick the reader).
 * `migrated` is true when the stored value was not already a v1 list;
 * `note` says in plain words what happened, for the Settings UI / log.
 */
export function migrateRootList(stored: unknown): {
  list: RootRegistryList;
  migrated: boolean;
  note: string;
} {
  if (stored === null || stored === undefined) {
    return {
      list: defaultRootList(),
      migrated: true,
      note: "No root registries stored — using the default single root (Stanley / main root).",
    };
  }
  if (typeof stored === "string") {
    if (!isValidRootRepo(stored)) {
      return {
        list: defaultRootList(),
        migrated: true,
        note: `Stored root "${stored}" is not a valid owner/repo — using the default single root instead.`,
      };
    }
    const [owner] = stored.split("/") as [string, string];
    return {
      list: {
        version: "1",
        roots: [
          {
            id: rootIdForRepo(stored),
            repo: stored,
            manifestUrl: manifestUrlForRepo(stored),
            masterGithubUser: owner,
            label: stored,
            primary: true,
          },
        ],
      },
      migrated: true,
      note: `Migrated the single stored root "${stored}" to the Root Registries list as the primary.`,
    };
  }
  if (typeof stored === "object") {
    const obj = stored as Record<string, unknown>;
    if (typeof obj.rootRepo === "string" && obj.roots === undefined) {
      return migrateRootList(obj.rootRepo);
    }
    if (obj.version === "1" && Array.isArray(obj.roots)) {
      try {
        return {
          list: parseRootList(stored),
          migrated: false,
          note: "Root Registries list loaded as stored.",
        };
      } catch (err) {
        return {
          list: defaultRootList(),
          migrated: true,
          note: `Stored Root Registries list is invalid (${err instanceof Error ? err.message : String(err)}) — using the default single root instead.`,
        };
      }
    }
  }
  return {
    list: defaultRootList(),
    migrated: true,
    note: "Stored root registries value is not recognised — using the default single root.",
  };
}

/** Add a root repo as a non-primary peer. The id is derived from the
 *  repo; the label defaults to the repo. Throws on a bad repo, a
 *  duplicate repo, or an id collision. Returns the new list and the
 *  added root. The input list is not mutated. */
export function addRoot(
  list: RootRegistryList,
  repo: string,
  label?: string,
): { list: RootRegistryList; root: RootRegistry } {
  if (!isValidRootRepo(repo)) {
    throw new Error(`cannot add root "${repo}" — it is not a valid owner/repo`);
  }
  if (list.roots.some((r) => r.repo.toLowerCase() === repo.toLowerCase())) {
    throw new Error(`root "${repo}" is already in the Root Registries list`);
  }
  const id = rootIdForRepo(repo);
  if (list.roots.some((r) => r.id === id)) {
    throw new Error(`root "${repo}" collides with the existing root id "${id}"`);
  }
  const [owner] = repo.split("/") as [string, string];
  const root: RootRegistry = {
    id,
    repo,
    manifestUrl: manifestUrlForRepo(repo),
    masterGithubUser: owner,
    label: label && label.length > 0 ? label : repo,
    primary: false,
  };
  return { list: { version: "1", roots: [...list.roots, root] }, root };
}

/**
 * Remove a root. Removing the last root is refused (the client always
 * has a primary). Removing the primary promotes the next root in list
 * order and the returned note says so. Returns the new list and a
 * plain-words note. The input list is not mutated.
 */
export function removeRoot(
  list: RootRegistryList,
  id: string,
): { list: RootRegistryList; note: string } {
  const idx = list.roots.findIndex((r) => r.id === id);
  if (idx === -1) throw new Error(`no root with id "${id}" in the Root Registries list`);
  if (list.roots.length === 1) {
    throw new Error(
      `cannot remove "${id}" — it is the last root. The client always keeps one primary root, even if it is unreachable.`,
    );
  }
  const removed = list.roots[idx] as RootRegistry;
  const rest = list.roots.filter((r) => r.id !== id);
  if (removed.primary) {
    const next = rest[0] as RootRegistry;
    return {
      list: {
        version: "1",
        roots: rest.map((r) =>
          r.id === next.id ? { ...r, primary: true } : { ...r, primary: false },
        ),
      },
      note: `Removed the primary root "${removed.repo}". "${next.repo}" is now the primary root.`,
    };
  }
  return {
    list: { version: "1", roots: rest },
    note: `Removed root "${removed.repo}".`,
  };
}

/** Make the named root the primary (exactly one primary afterwards).
 *  The new primary moves to the front of the list: the design's
 *  invariant is that the first entry is the primary. Throws on an
 *  unknown id. The input list is not mutated. */
export function setPrimary(list: RootRegistryList, id: string): RootRegistryList {
  const idx = list.roots.findIndex((r) => r.id === id);
  if (idx === -1) {
    throw new Error(`no root with id "${id}" in the Root Registries list`);
  }
  const chosen = list.roots[idx] as RootRegistry;
  const rest = list.roots.filter((r) => r.id !== id);
  return {
    version: "1",
    roots: [
      { ...chosen, primary: true },
      ...rest.map((r) => ({ ...r, primary: false })),
    ],
  };
}

/** Move a root one step up or down in list order (list order is the
 *  peer fallback order, and the first entry is the primary). Moving
 *  past the edge is a no-op returning the list unchanged. Throws on an
 *  unknown id. The input list is not mutated. */
export function moveRoot(
  list: RootRegistryList,
  id: string,
  direction: "up" | "down",
): RootRegistryList {
  const idx = list.roots.findIndex((r) => r.id === id);
  if (idx === -1) throw new Error(`no root with id "${id}" in the Root Registries list`);
  const swap = direction === "up" ? idx - 1 : idx + 1;
  if (swap < 0 || swap >= list.roots.length) return list;
  const roots = [...list.roots];
  const tmp = roots[idx] as RootRegistry;
  roots[idx] = roots[swap] as RootRegistry;
  roots[swap] = tmp;
  // The primary is always the first entry: if the move changed which
  // root is first, the new first root becomes primary.
  const first = roots[0] as RootRegistry;
  return {
    version: "1",
    roots: roots.map((r) => ({ ...r, primary: r.id === first.id })),
  };
}

/** The primary root of a list (the first entry, by the list invariant). */
export function primaryRoot(list: RootRegistryList): RootRegistry {
  const found = list.roots.find((r) => r.primary) ?? list.roots[0];
  if (!found) throw new Error("root registry list is empty");
  return found;
}

// ---------------------------------------------------------------------------
// Storage. The store holds the raw stored value (unknown) so migration
// runs on load; save() writes a validated v1 list. Same pattern as the
// keyring store (network/accounts.ts): one IndexedDB database, one
// object store, one key.
// ---------------------------------------------------------------------------

export interface RootListStore {
  load(): Promise<unknown | null>;
  save(list: RootRegistryList): Promise<void>;
}

/** In-memory store for tests and for environments without IndexedDB. */
export function createMemoryRootListStore(initial?: unknown): RootListStore & {
  peek(): unknown | null;
} {
  let data: unknown | null = initial ?? null;
  return {
    async load() {
      return data;
    },
    async save(list) {
      data = list;
    },
    peek() {
      return data;
    },
  };
}

const IDB_ROOTS_DB = "arknetz-roots";
const IDB_ROOTS_STORE = "roots";

/** Browser/IndexedDB store for the roots list. */
export function createIndexedDBRootListStore(): RootListStore {
  if (typeof indexedDB === "undefined") {
    throw new Error("IndexedDB is not available in this environment");
  }
  const open = (): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_ROOTS_DB, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(IDB_ROOTS_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  return {
    async load() {
      const db = await open();
      try {
        return await new Promise<unknown | null>((resolve, reject) => {
          const r = db
            .transaction(IDB_ROOTS_STORE, "readonly")
            .objectStore(IDB_ROOTS_STORE)
            .get("v1");
          r.onsuccess = () => resolve((r.result as unknown) ?? null);
          r.onerror = () => reject(r.error);
        });
      } finally {
        db.close();
      }
    },
    async save(list) {
      const db = await open();
      try {
        await new Promise<void>((resolve, reject) => {
          const r = db
            .transaction(IDB_ROOTS_STORE, "readwrite")
            .objectStore(IDB_ROOTS_STORE)
            .put(list, "v1");
          r.onsuccess = () => resolve();
          r.onerror = () => reject(r.error);
        });
      } finally {
        db.close();
      }
    },
  };
}

/** Load the stored value and migrate it to a v1 list (default when
 *  nothing is stored). The migration note is returned alongside so the
 *  shell can log it on first launch. */
export async function loadRootList(store: RootListStore): Promise<{
  list: RootRegistryList;
  migrated: boolean;
  note: string;
}> {
  return migrateRootList(await store.load());
}
