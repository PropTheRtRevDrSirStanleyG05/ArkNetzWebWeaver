// Bug hunt 11 — PANELS-A sweep (Mail / ArkDrive / P2P / Calls).
// Each test pins a defect found in the live panel pass or the
// state-machine corner audit; all fail on the pre-hunt tree.
import test from "node:test";
import assert from "node:assert/strict";
import { mountP2PPanel } from "../src/lib/p2p/panel.js";
import { defaultP2PSettings } from "../src/lib/p2p/types.js";
import { buildPeerAd, parsePeerAd, PEER_AD_TTL_MS } from "../src/lib/p2p/identity.js";
import { electMixer, electionScore, CALL_NO_RELAY_NOTE } from "../src/lib/p2p/media.js";
import { GroupCall } from "../src/lib/p2p/mixer.js";
import { createMemoryP2PStore, normalizeP2PPersistedState, normalizeP2PSettings } from "../src/lib/p2p/store.js";
import { LocalCallRecorder } from "../src/lib/p2p/call-session.js";
import { CALLS_OFF_COPY, CALLS_NO_VOLUNTEER_COPY } from "../src/lib/p2p/call-panel.js";
import { ScreenShareSession } from "../src/lib/p2p/screen-share.js";
import { Inbox, createMemoryMailStore, normaliseSubject, replyAllRecipients } from "../src/lib/mail/inbox.js";
import { ContactsDirectory } from "../src/lib/mail/contacts.js";
import { formatSentAt, snippetOf } from "../src/lib/mail/mail-ui.js";
import { packStoredChunk, splitBytes } from "../src/lib/drive/chunks.js";
import {
  DropUploadTracker,
  dropUploadProgressView,
  formatBytes,
  formatDate,
  quotaView,
  uploadProgressView,
} from "../src/lib/drive/drive-ui.js";
import { VaultManager } from "../src/lib/drive/drive.js";
import type { VaultBackend } from "../src/lib/drive/types.js";
import type { VaultBackendClient } from "../src/lib/drive/backends.js";
import type { StoredMail } from "../src/lib/mail/types.js";

// --- tiny fake DOM for mountP2PPanel (ids + focus tracking) ----------
class FakeEl {
  disabled = false;
  checked = false;
  value = "";
  focused = false;
  private readonly listeners = new Map<string, Array<() => void>>();
  constructor(readonly id: string, tagHtml: string) {
    if (/\bdisabled\b/.test(tagHtml)) this.disabled = true;
    if (/\bchecked\b/.test(tagHtml)) this.checked = true;
    this.value = /value="([^"]*)"/.exec(tagHtml)?.[1] ?? "";
  }
  addEventListener(type: string, fn: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  click(): void {
    if (!this.disabled) for (const fn of this.listeners.get("click") ?? []) fn();
  }
  focus(): void {
    this.focused = true;
  }
}
class FakeRoot {
  #html = "";
  #els = new Map<string, FakeEl>();
  get innerHTML(): string {
    return this.#html;
  }
  set innerHTML(v: string) {
    this.#html = v;
    this.#els = new Map();
    for (const m of v.matchAll(/<(?:button|input|select)\b[^>]*id="([^"]+)"[^>]*>/g)) {
      const id = m[1] as string;
      this.#els.set(id, new FakeEl(id, m[0]));
    }
  }
  querySelector(selector: string): FakeEl | null {
    return selector.startsWith("#") ? (this.#els.get(selector.slice(1)) ?? null) : null;
  }
}
function p2pDeps(overrides: Record<string, unknown> = {}) {
  return {
    settings: defaultP2PSettings(),
    peerId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    selfAddress: "alice@example.arknetz",
    connectedPeers: [],
    iceServersInEffect: [],
    ...overrides,
  };
}

test("hunt11 p2p panel: toggling restores keyboard focus to the toggle", () => {
  const root = new FakeRoot();
  mountP2PPanel(root as unknown as HTMLElement, p2pDeps() as never);
  root.querySelector("#an-p2p-toggle-master")!.click();
  assert.equal(
    root.querySelector("#an-p2p-toggle-master")!.focused,
    true,
    "re-render must not drop focus to the body",
  );
  root.querySelector("#an-p2p-toggle-sites")!.click();
  assert.equal(root.querySelector("#an-p2p-toggle-sites")!.focused, true);
});

test("hunt11 p2p panel: rotate/reset display the NEW peer ID", async () => {
  const root = new FakeRoot();
  mountP2PPanel(
    root as unknown as HTMLElement,
    p2pDeps({
      onRotatePeerId: async () => "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      onResetPeerId: async () => "cccccccccccccccccccccccccccccccc",
    }) as never,
  );
  root.querySelector("#an-p2p-rotate-id")!.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(root.innerHTML.includes("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), "new id shown");
  assert.ok(!root.innerHTML.includes("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), "old id gone");
  root.querySelector("#an-p2p-reset-id")!.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(root.innerHTML.includes("cccccccccccccccccccccccccccccccc"));
});

test("hunt11 peer ad: NaN/Infinity/over-TTL expiry never trusted", () => {
  const now = 1_800_000_000_000;
  const ad = buildPeerAd({
    peerId: "a".repeat(32),
    address: "Alice@Example.Arknetz",
    domain: "example.arknetz",
    owner: "alice",
    capabilities: ["site"],
    serves: [],
    now,
  });
  assert.equal(parsePeerAd(ad, undefined, now).address, "alice@example.arknetz");
  assert.throws(() => parsePeerAd({ ...ad, expiresAt: Number.NaN }, undefined, now), /valid/);
  assert.throws(() => parsePeerAd({ ...ad, expiresAt: Infinity }, undefined, now), /valid/);
  assert.throws(() => parsePeerAd({ ...ad, updatedAt: Number.NaN }, undefined, now), /valid/);
  assert.throws(
    () => parsePeerAd({ ...ad, expiresAt: now + PEER_AD_TTL_MS + 1 }, undefined, now),
    /TTL/,
  );
  assert.throws(() => parsePeerAd({ ...ad, expiresAt: now }, undefined, now), /TTL|expired/);
});

test("hunt11 mixer election: NaN score cannot win or block displacement", () => {
  assert.equal(electionScore(Number.NaN, Number.NaN), 0);
  assert.equal(
    electMixer([
      { peerId: "a", score: Number.NaN, volunteer: true },
      { peerId: "b", score: 0.1, volunteer: true },
    ]),
    "b",
  );
});

test("hunt11 group call: unknown/duplicate leave is a no-op", () => {
  const events: string[] = [];
  const group = new GroupCall({
    groupId: "g1",
    selfPeerId: "self",
    selfAddress: "self@example.arknetz",
    volunteerMixer: false,
    mediaConnector: () => {
      throw new Error("not used");
    },
    sendControl: () => undefined,
    onEvent: (e) => events.push(e.type),
  });
  group.join();
  group.removeParticipant("ghost");
  assert.deepEqual(events.filter((t) => t === "participant-left"), []);
});

test("hunt11 p2p store: settings copies do not share TURN urls/media", async () => {
  const store = createMemoryP2PStore();
  const first = await store.get();
  first.settings.turn.urls.push("turn:evil.example");
  first.settings.media.enabled = true;
  const second = await store.get();
  assert.deepEqual(second.settings.turn.urls, []);
  assert.equal(second.settings.media.enabled, false);
  const peeked = store.peek();
  peeked.settings.turn.urls.push("turn:evil.example");
  assert.deepEqual(store.peek().settings.turn.urls, []);
});

test("hunt11 p2p settings normalise: maxPeers floor, urls/domains cleaned", () => {
  const s = normalizeP2PSettings({
    maxPeers: 0.5,
    turn: { urls: [" turn:a.example ", "", "turn:a.example", 42] },
  });
  assert.ok(s.maxPeers >= 1);
  assert.deepEqual(s.turn.urls, ["turn:a.example"]);
  const state = normalizeP2PPersistedState({
    ownDomains: ["Example.Arknetz", "example.arknetz", "not a domain", ""],
  });
  assert.deepEqual(state.ownDomains, ["example.arknetz"]);
});

test("hunt11 calls copy: directions name the P2P panel, not Settings", () => {
  for (const copy of [CALLS_OFF_COPY, CALLS_NO_VOLUNTEER_COPY, CALL_NO_RELAY_NOTE]) {
    assert.ok(!copy.includes("Settings → P2P"), copy);
    assert.ok(copy.includes("P2P panel"), copy);
  }
});

test("hunt11 recorder: stopAsync includes the async final chunk", async () => {
  const session = { canRecord: () => true };
  let recorder: {
    ondataavailable: ((e: { data: Blob }) => void) | null;
    onstop: (() => void) | null;
    state: "inactive" | "recording" | "paused";
    start(): void;
    stop(): void;
  };
  const factory = () => {
    recorder = {
      ondataavailable: null,
      onstop: null,
      state: "inactive",
      start() {
        this.state = "recording";
        this.ondataavailable?.({ data: new Blob(["first"]) });
      },
      stop() {
        // Real MediaRecorder: final chunk + stop event are async.
        setTimeout(() => {
          this.ondataavailable?.({ data: new Blob(["final"]) });
          this.state = "inactive";
          this.onstop?.();
        }, 0);
      },
    };
    return recorder;
  };
  const rec = new LocalCallRecorder(session as never, factory as never);
  assert.equal(rec.start({} as MediaStream), true);
  const blobs = await rec.stopAsync();
  assert.equal(blobs.length, 2, "final chunk must not be dropped");
  assert.equal(await blobs[1]!.text(), "final");
});

test("hunt11 screen share: concurrent starts capture once", async () => {
  let captures = 0;
  const track = { id: "screen", kind: "video" as const, enabled: true, stop: () => undefined };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [],
    getVideoTracks: () => [track],
    addTrack: () => undefined,
    removeTrack: () => undefined,
  };
  const devices = {
    hasGetDisplayMedia: true,
    getDisplayMedia: async () => {
      captures++;
      await new Promise((r) => setTimeout(r, 10));
      return stream;
    },
  };
  const call = {
    state: "connected",
    replaceVideoTrack: async () => true,
    restoreVideoTrack: async () => undefined,
  };
  const share = new ScreenShareSession(
    devices as never,
    "Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0",
  );
  const [a, b] = await Promise.all([share.start(call as never), share.start(call as never)]);
  assert.equal(captures, 1);
  assert.equal(a, b);
});

// --- mail -------------------------------------------------------------
function storedMail(overrides: Partial<StoredMail> = {}): StoredMail {
  return {
    envelope: {
      version: "arknetz-mail/1",
      messageId: "m1",
      threadId: "t1",
      from: "bob@example.arknetz",
      recipients: ["alice@example.arknetz"],
      sentAt: 1_800_000_000_000,
      ivB64: "",
      ciphertextB64: "",
      wrappedKeys: [],
      compressedBytes: 0,
    },
    folder: "inbox",
    unread: true,
    receivedAt: 1_800_000_000_000,
    ...overrides,
  } as StoredMail;
}

test("hunt11 mail: reply-all dedupes across To/CC case-insensitively", () => {
  const plain = {
    from: "Bob@example.arknetz",
    to: ["alice@example.arknetz", "carol@example.arknetz"],
    cc: ["bob@example.arknetz", "Carol@example.arknetz", "dave@example.arknetz"],
  };
  const { to, cc } = replyAllRecipients(plain as never, "alice@example.arknetz");
  assert.deepEqual(to, ["Bob@example.arknetz", "carol@example.arknetz"]);
  assert.deepEqual(cc, ["dave@example.arknetz"]);
});

test("hunt11 mail: repeated Re:/Fwd: prefixes normalise for threading", () => {
  assert.equal(normaliseSubject("Re: Re: Fwd:  Hello   World"), "hello world");
  assert.equal(normaliseSubject("Re[2]: Hello"), "hello");
});

test("hunt11 mail: search survives a corrupt sentAt", async () => {
  const store = createMemoryMailStore();
  const bad = storedMail();
  bad.envelope.sentAt = Number.NaN;
  await store.put(bad);
  const inbox = new Inbox(store, { address: "alice@example.arknetz" } as never);
  assert.equal((await inbox.search({ query: "bob" })).length, 1);
  assert.equal((await inbox.search({ date: "2027-01-15" })).length, 0);
});

test("hunt11 mail: re-receive records the inbox Issue number", async () => {
  const store = createMemoryMailStore();
  const inbox = new Inbox(store, { address: "alice@example.arknetz" } as never);
  const envelope = storedMail().envelope;
  await inbox.receive(envelope);
  const again = await inbox.receive(envelope, 42);
  assert.equal(again.issueNumber, 42);
  assert.equal((await store.get(envelope.messageId))!.issueNumber, 42);
});

test("hunt11 mail: thread participants include To/CC, subject from any message", async () => {
  const store = createMemoryMailStore();
  const sealed = storedMail();
  const opened = storedMail({
    plaintext: {
      version: "arknetz-mail/1",
      messageId: "m2",
      threadId: "t1",
      from: "bob@example.arknetz",
      to: ["alice@example.arknetz"],
      cc: ["carol@example.arknetz"],
      subject: "Hello",
      body: "hi",
      sentAt: 1_800_000_100_000,
      attachments: [],
    },
  } as Partial<StoredMail>);
  opened.envelope = { ...opened.envelope, messageId: "m2", sentAt: 1_800_000_100_000 };
  await store.put(sealed);
  await store.put(opened);
  const inbox = new Inbox(store, { address: "alice@example.arknetz" } as never);
  const threads = await inbox.threads();
  assert.equal(threads.length, 1);
  assert.equal(threads[0]!.subject, "Hello");
  assert.ok(threads[0]!.participants.includes("carol@example.arknetz"));
  assert.ok(threads[0]!.participants.includes("alice@example.arknetz"));
});

test("hunt11 contacts: stale entry cannot roll back a rotated key; limit clamped", () => {
  const entry = (x: string, updatedAt: number) => ({
    address: "alice@example.arknetz",
    publicKeyJwk: { kty: "OKP", crv: "X25519", x },
    updatedAt,
  });
  const dir = new ContactsDirectory([entry("new-key", 200) as never]);
  dir.add(entry("old-key", 100) as never);
  assert.equal(dir.lookup("alice@example.arknetz")!.publicKeyJwk.x, "new-key");
  assert.equal(dir.search("alice", -1).length, 0);
});

test("hunt11 mail-ui: invalid sentAt and snippet cap", () => {
  assert.equal(formatSentAt(Number.NaN), "unknown date");
  assert.equal(formatSentAt(Infinity), "unknown date");
  assert.equal(snippetOf("hello world", 0), "…");
  assert.equal(snippetOf("hello world", Number.NaN), "hello world");
});

// --- drive ------------------------------------------------------------
test("hunt11 drive chunks: bad chunk size / IV length refused, not looped/corrupt", async () => {
  await assert.rejects(() => splitBytes(new Uint8Array([1]), 0), /chunk size/);
  await assert.rejects(() => splitBytes(new Uint8Array([1]), Number.NaN), /chunk size/);
  assert.throws(() => packStoredChunk(new Uint8Array(8), new Uint8Array(4)), /12 bytes/);
});

test("hunt11 drive-ui: formatBytes/formatDate/percent corners", () => {
  assert.equal(formatBytes(Number.NaN), "0 B");
  assert.equal(formatBytes(-5), "0 B");
  assert.equal(formatBytes(Infinity), "0 B");
  assert.equal(formatDate(Number.NaN), "unknown date");
  assert.equal(uploadProgressView("f", 200, 100, 3, 2).percent, 100);
  assert.equal(
    dropUploadProgressView({
      fileName: "f",
      relativePath: "f",
      stage: "uploading",
      bytesDone: 200,
      bytesTotal: 100,
      chunksDone: 2,
      chunksTotal: 2,
      chunksDeduped: 0,
    }).percent,
    100,
  );
  const quota = quotaView({
    backend: { kind: "gh", uri: "gh:a/b", repo: "a/b", accountId: "a" },
    fileCount: 0,
    folderCount: 0,
    blobCount: 0,
    usedBytes: 0,
    quotaBytes: 100,
    usedRatio: Number.NaN,
  } as never);
  assert.equal(quota.percentUsed, 0);
});

test("hunt11 drive drop tracker: duplicate paths keep both rows", () => {
  const tracker = new DropUploadTracker();
  tracker.start("notes.txt", 10);
  tracker.start("notes.txt", 20);
  const progress = (stage: "done" | "error", bytesTotal: number) => ({
    fileName: "notes.txt",
    relativePath: "notes.txt",
    stage,
    bytesDone: bytesTotal,
    bytesTotal,
    chunksDone: 1,
    chunksTotal: 1,
    chunksDeduped: 0,
  });
  tracker.update(progress("done", 10));
  tracker.update(progress("error", 20));
  const view = tracker.view();
  assert.equal(view.total, 2);
  assert.equal(view.doneCount, 1);
  assert.equal(view.failedCount, 1);
});

class MemoryClient implements VaultBackendClient {
  readonly kind = "gh" as const;
  readonly repo = "alice/arknetz-vault";
  readonly branch = "main";
  readonly store = new Map<string, Uint8Array>();
  async putBlob(path: string, data: Uint8Array): Promise<void> {
    this.store.set(path, new Uint8Array(data));
  }
  async getBlob(path: string): Promise<Uint8Array | null> {
    const found = this.store.get(path);
    return found ? new Uint8Array(found) : null;
  }
  async deleteBlob(path: string): Promise<void> {
    this.store.delete(path);
  }
  async listBlobs(prefix: string): Promise<string[]> {
    return [...this.store.keys()].filter((k) => k.startsWith(prefix));
  }
}
const backend: VaultBackend = {
  kind: "gh",
  uri: "gh:alice/arknetz-vault",
  repo: "alice/arknetz-vault",
  accountId: "alice",
};

test("hunt11 drive: '..' and slash names refused; dropped '..' file errors per-file", async () => {
  const vault = new VaultManager(backend, new MemoryClient());
  await vault.open("test-passphrase");
  await assert.rejects(() => vault.createFolder(".."), /not a usable/);
  await assert.rejects(() => vault.uploadFile("a/b.txt", new Uint8Array([1])), /not a usable/);
  const results = await vault.uploadDroppedFiles([{ path: "..", data: new Uint8Array([1]) }]);
  assert.equal(results[0]!.file, null);
  assert.ok(results[0]!.error);
  assert.equal((await vault.listAllFiles()).length, 0);
});

test("hunt11 drive: parent cycle in corrupt manifest cannot hang delete/move", async () => {
  const vault = new VaultManager(backend, new MemoryClient());
  await vault.open("test-passphrase");
  const a = await vault.createFolder("A");
  const b = await vault.createFolder("B", a.id);
  const c = await vault.createFolder("C");
  // Corrupt the manifest into an A<->B parent cycle.
  const manifest = (vault as unknown as { manifest: { entries: Array<{ id: string; parentId: string | null }> } }).manifest;
  manifest.entries.find((e) => e.id === a.id)!.parentId = b.id;
  const confirmation = await vault.prepareDelete(a.id);
  assert.ok(confirmation.descendantCount <= 2);
  await assert.rejects(() => vault.moveEntry(c.id, a.id), /corrupt|itself/);
});
