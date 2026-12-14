// ArkNetzWebWeaver — protocol mail mailing lists (Phase 1).
// Thread turn 18: mailing lists live in mail_lists.json.zst, e.g.
// staff@computers.edu. Small groups (1-10) get payload + wrapped key
// per inbox; large lists (e.g. 50) store the payload once in the
// sender outbox / IA and drop a 120-byte pointer + wrapped key per
// inbox.
//
// This module owns list definitions, expansion, and the large-list
// pointer shape, plus the large-list OUTBOX WRITER (fix round 2,
// item 6): buildLargeListOutbox stores the sealed payload ONCE and
// produces one pointer delivery per recipient, and openPointerMail
// resolves a pointer back to the decrypted message. It does NOT send
// anything itself — delivery.ts (MailDelivery.deliverLargeList) does
// the storing + delivering, through the injected fetch/store.

import { RAW_GITHUB_BASE } from "../config.js";
import { decompressJson } from "../zstd.js";
import { addressFingerprint, openMail } from "./crypto.js";
import { sha256Hex } from "./delivery.js";
import {
  LARGE_LIST_THRESHOLD,
  type EncryptedMailEnvelope,
  type LargeListOutbox,
  type MailAddress,
  type MailPlaintext,
  type MailPointer,
  type MailingList,
  type PointerDelivery,
  type WrappedKeyEntry,
} from "./types.js";

/** Validate a mailing-list definition (parse-time, loud on bad data). */
export function parseMailingList(raw: unknown): MailingList {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("mailing list is not an object");
  }
  const l = raw as Record<string, unknown>;
  // Hunt 12: hand-edited entries with whitespace padding
  // (" staff@… ", " bob@… ") parsed verbatim — the list was then
  // unfindable by its real address and members were mailed with
  // spaces attached. Trim address/members like expandRecipients
  // already trims direct addresses.
  const address = typeof l.address === "string" ? l.address.trim() : "";
  if (!address.includes("@")) {
    throw new Error(`mailing list has an invalid address: ${String(l.address)}`);
  }
  if (!Array.isArray(l.members)) {
    throw new Error(`mailing list ${address} has no members array`);
  }
  const members = (l.members as unknown[]).filter(
    (m): m is string => typeof m === "string" && m.trim().includes("@"),
  );
  if (members.length !== (l.members as unknown[]).length) {
    throw new Error(`mailing list ${address} has invalid member addresses`);
  }
  return {
    address: address as MailAddress,
    name: typeof l.name === "string" && l.name.trim() ? l.name : address,
    domain:
      typeof l.domain === "string" && l.domain.trim()
        ? l.domain.trim().toLowerCase()
        : address.split("@")[1]!.toLowerCase(),
    members: [...new Set(members.map((m) => m.trim().toLowerCase()))] as MailAddress[],
    owner: typeof l.owner === "string" ? l.owner.trim() : "",
    updatedAt:
      typeof l.updatedAt === "number" && Number.isFinite(l.updatedAt) ? l.updatedAt : 0,
  };
}

/** Parse mail_lists.json.zst (decompressed): { lists: MailingList[] }. */
export function parseMailLists(raw: unknown): MailingList[] {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("mail_lists file is not an object");
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.lists)) throw new Error("mail_lists file has no lists array");
  return obj.lists.map((l) => parseMailingList(l));
}

export function serialiseMailLists(lists: MailingList[]): unknown {
  return { version: "arknetz-mail-lists/1", updatedAt: Date.now(), lists };
}

/** In-memory list store. The app fills it from the site repo's
 *  mail_lists.json.zst (per domain) and the coordinator wires
 *  persistence later. */
export class MailListStore {
  private readonly byAddress = new Map<string, MailingList>();

  constructor(lists: MailingList[] = []) {
    for (const l of lists) this.add(l);
  }

  get size(): number {
    return this.byAddress.size;
  }

  add(list: MailingList): void {
    this.byAddress.set(list.address.toLowerCase(), parseMailingList(list));
  }

  remove(address: MailAddress): boolean {
    return this.byAddress.delete(address.toLowerCase());
  }

  lookup(address: MailAddress): MailingList | undefined {
    return this.byAddress.get(address.toLowerCase());
  }

  has(address: MailAddress): boolean {
    return this.byAddress.has(address.toLowerCase());
  }

  all(): MailingList[] {
    return [...this.byAddress.values()].sort((a, b) =>
      a.address.localeCompare(b.address),
    );
  }

  /** Expand one list address to its members (deduped, lowercased).
   *  Throws when the address is not a known list. */
  expand(address: MailAddress): MailAddress[] {
    const list = this.lookup(address);
    if (!list) throw new Error(`unknown mailing list: ${address}`);
    return [...list.members];
  }

  /** Expand one known list to the people on it, following lists
   *  nested inside it (hunt 11: a member that is itself a list used
   *  to be mailed as if it were a person — the preview promised
   *  delivery to the list address and the seal then failed for want
   *  of a key, or worse, sealed to an address nobody opens). Cycles
   *  (staff lists team, team lists staff) terminate: each list is
   *  followed once. A member that looks like a list but is not a
   *  known list is reported in unknownLists, exactly like a
   *  list-looking direct address, so nobody is silently missed. */
  expandList(address: MailAddress): { members: MailAddress[]; unknownLists: MailAddress[] } {
    const members: MailAddress[] = [];
    const unknownLists: MailAddress[] = [];
    const seenPeople = new Set<string>();
    const seenLists = new Set<string>();
    // Hunt 12: iterative walk — a crafted mail_lists file chaining
    // tens of thousands of nested lists overflowed the call stack
    // (RangeError out of compose) with the recursive walk. Explicit
    // frames keep the old depth-first member order.
    const root = this.lookup(address);
    const stack: { list: MailingList; next: number }[] = [];
    if (root) {
      seenLists.add(root.address.toLowerCase());
      stack.push({ list: root, next: 0 });
    }
    while (stack.length > 0) {
      const frame = stack[stack.length - 1] as { list: MailingList; next: number };
      if (frame.next >= frame.list.members.length) {
        stack.pop();
        continue;
      }
      const member = frame.list.members[frame.next++] as MailAddress;
      const nested = this.lookup(member);
      if (nested) {
        const key = nested.address.toLowerCase();
        if (!seenLists.has(key)) {
          seenLists.add(key);
          stack.push({ list: nested, next: 0 });
        }
      } else if (member.includes("@") && this.looksLikeListAddress(member)) {
        if (!unknownLists.includes(member)) unknownLists.push(member);
      } else if (!seenPeople.has(member)) {
        seenPeople.add(member);
        members.push(member);
      }
    }
    return { members, unknownLists };
  }

  /** Expand a mixed recipient list: list addresses expand in place,
   *  direct addresses pass through. Returns the expanded recipients
   *  plus the list addresses that were unknown (so the UI can report
   *  them instead of silently dropping mail). Sender is never a
   *  recipient of their own list mail. */
  expandRecipients(
    addresses: MailAddress[],
    sender: MailAddress,
  ): { recipients: MailAddress[]; unknownLists: MailAddress[] } {
    const recipients: string[] = [];
    const unknownLists: MailAddress[] = [];
    const seen = new Set<string>([sender.toLowerCase()]);
    const reportUnknown = (addr: MailAddress): void => {
      if (!unknownLists.some((u) => u.toLowerCase() === addr.toLowerCase())) {
        unknownLists.push(addr);
      }
    };
    for (const raw of addresses) {
      const addr = raw.trim().toLowerCase();
      if (!addr || seen.has(addr)) continue;
      const list = this.lookup(addr);
      if (list) {
        const expanded = this.expandList(addr);
        for (const unknown of expanded.unknownLists) reportUnknown(unknown);
        for (const m of expanded.members) {
          if (!seen.has(m)) {
            seen.add(m);
            recipients.push(m);
          }
        }
      } else if (addr.includes("@") && this.looksLikeListAddress(addr)) {
        reportUnknown(raw.trim() as MailAddress);
      } else {
        seen.add(addr);
        recipients.push(addr);
      }
    }
    return { recipients, unknownLists };
  }

  /** Heuristic for the "unknown list" report: an address whose local
   *  part is a bare role/plural word (staff, team, all, everyone,
   *  members, announce) reads as a list address, not a person. A
   *  dotted personal name (alice.smith@) does not. */
  looksLikeListAddress(address: MailAddress): boolean {
    const local = address.split("@")[0] ?? "";
    return /^(staff|team|all|everyone|members|announce|announcements|dev|devs|mods|admins|support|info|contact|news|updates)$/.test(
      local,
    );
  }
}

/** Is this recipient count a "large list" (payload stored once +
 *  pointer per inbox)? */
export function isLargeList(recipientCount: number): boolean {
  return recipientCount >= LARGE_LIST_THRESHOLD;
}

/** Build the ~120-byte pointer for a sealed envelope, for large-list
 *  delivery. `payloadRef` names where the sealed payload lives, e.g.
 *  "gh:alice/mail-outbox#<messageId>". The payload hash is SHA-256
 *  over the envelope JSON so a recipient can verify the copy they
 *  fetch is the one the sender sealed. */
export async function buildMailPointer(
  envelope: EncryptedMailEnvelope,
  payloadRef: string,
): Promise<MailPointer> {
  const payloadJson = JSON.stringify(envelope);
  return {
    kind: "arknetz-mail-pointer/1",
    payloadRef,
    payloadSha256: await sha256Hex(payloadJson),
    payloadBytes: new TextEncoder().encode(payloadJson).length,
    messageId: envelope.messageId,
    threadId: envelope.threadId,
  };
}

/** Turn a sealed group envelope into one pointer delivery per
 *  recipient: the SAME pointer (payload stored once) + each
 *  recipient's own wrapped key from the envelope. The per-inbox Issue
 *  then carries the pointer JSON (~314 bytes with full-length ids)
 *  + one 72-byte wrapped key (base64 in the delivery JSON) instead
 *  of the whole ciphertext. Throws if a recipient has no
 *  wrapped key in the envelope (e.g. a list member added after the
 *  seal — re-seal instead of silently dropping them). */
export async function makePointerDeliveriesForKeys(
  envelope: EncryptedMailEnvelope,
  pointer: MailPointer,
  recipients: MailAddress[],
): Promise<PointerDelivery[]> {
  const byFingerprint = new Map<string, WrappedKeyEntry>(
    envelope.wrappedKeys.map((w) => [w.fingerprint, w]),
  );
  const out: PointerDelivery[] = [];
  for (const recipient of recipients) {
    const fingerprint = await addressFingerprint(recipient);
    const wrappedKey = byFingerprint.get(fingerprint);
    if (!wrappedKey) {
      throw new Error(
        `no wrapped key for ${recipient} in envelope ${envelope.messageId} — re-seal with them included`,
      );
    }
    out.push({ recipient, pointer, wrappedKey });
  }
  return out;
}

// --- large-list outbox writer (fix round 2, item 6) ----------------------

/** The payload reference for a large-list send: the sender's outbox
 *  location for this message, e.g. "gh:alice/mail-outbox#<messageId>".
 *  The outbox itself is the sender's repo (or IA object) that holds
 *  the single stored copy of the sealed payload; the pointer is what
 *  each recipient's inbox Issue carries. */
export function outboxPayloadRef(senderGithubUser: string, messageId: string): string {
  return `gh:${senderGithubUser}/mail-outbox#${messageId}`;
}

/** THE WRITER: turn a sealed envelope for a large recipient set into
 *  the outbox write — the sealed payload stored ONCE (one
 *  `payloadJson` string) plus one pointer delivery per recipient.
 *  Every delivery shares the SAME `pointer` object (identity, not a
 *  copy), so there is exactly one payload to store and the per-inbox
 *  cost is one pointer + one wrapped key, not one ciphertext. The
 *  caller stores `payloadJson` at `payloadRef` exactly once (see
 *  MailDelivery.deliverLargeList, which enforces the once) and then
 *  delivers each pointer. Recipients are deduped (case-insensitive);
 *  a recipient with no wrapped key in the envelope throws instead of
 *  being silently dropped — re-seal with them included. Intended for
 *  recipient counts at or above LARGE_LIST_THRESHOLD (50); smaller
 *  groups go through direct envelope delivery instead. */
export async function buildLargeListOutbox(
  envelope: EncryptedMailEnvelope,
  payloadRef: string,
  recipients: MailAddress[],
): Promise<LargeListOutbox> {
  if (recipients.length === 0) {
    throw new Error("cannot build a large-list outbox with no recipients");
  }
  const seen = new Set<string>();
  const unique: MailAddress[] = [];
  for (const recipient of recipients) {
    const lower = recipient.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(recipient);
    }
  }
  const payloadJson = JSON.stringify(envelope);
  const pointer = await buildMailPointer(envelope, payloadRef);
  const deliveries = await makePointerDeliveriesForKeys(envelope, pointer, unique);
  return {
    pointer,
    payloadRef,
    payloadJson,
    deliveries,
    recipientCount: unique.length,
  };
}

/** Verify a fetched payload against its pointer before trusting it:
 *  the byte length and the SHA-256 must both match the pointer, or
 *  the stored copy is not the one the sender sealed (wrong object,
 *  truncated fetch, or tampering). Throws with a plain message on
 *  any mismatch. */
export async function verifyPointerPayload(
  pointer: MailPointer,
  payloadJson: string,
): Promise<void> {
  const bytes = new TextEncoder().encode(payloadJson);
  if (bytes.length !== pointer.payloadBytes) {
    throw new Error(
      `pointer payload size mismatch for ${pointer.messageId}: pointer says ${pointer.payloadBytes} bytes, fetched payload is ${bytes.length}`,
    );
  }
  const hash = await sha256Hex(payloadJson);
  if (hash !== pointer.payloadSha256) {
    throw new Error(
      `pointer payload hash mismatch for ${pointer.messageId} — the fetched payload is not the one the sender sealed`,
    );
  }
}

/** Parse a fetched pointer payload into its envelope, refusing
 *  plainly when it is not one. Hunt 11: a payload of JSON "null"
 *  (hash and size matching a crafted pointer) crashed with a raw
 *  TypeError on envelope.messageId instead of the plain refusal. */
function parsePointerEnvelope(
  payloadJson: string,
  expectedMessageId: string,
): EncryptedMailEnvelope {
  let envelope: unknown;
  try {
    envelope = JSON.parse(payloadJson);
  } catch {
    throw new Error("stored mail payload is not valid JSON — refusing it");
  }
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
    throw new Error("stored mail payload is not a mail envelope — refusing it");
  }
  if ((envelope as EncryptedMailEnvelope).messageId !== expectedMessageId) {
    throw new Error(
      "stored mail payload messageId does not match the pointer — refusing it",
    );
  }
  return envelope as EncryptedMailEnvelope;
}

/** Resolve a pointer delivery: verify the fetched payload against
 *  the pointer (hash + size + messageId), then open it for the
 *  recipient. `payloadJson` is the stored payload fetched from
 *  `delivery.pointer.payloadRef` (sender outbox / IA). Throws when
 *  the delivery is not addressed to this recipient, when the payload
 *  fails verification, or when the recipient has no wrapped key in
 *  the envelope (non-recipient) — never a partial plaintext. */
export async function openPointerMail(
  delivery: PointerDelivery,
  payloadJson: string,
  recipientAddress: MailAddress,
  recipientPrivateKey: CryptoKey,
): Promise<MailPlaintext> {
  if (delivery.recipient.toLowerCase() !== recipientAddress.toLowerCase()) {
    throw new Error(
      `pointer delivery is not addressed to ${recipientAddress} (it is for ${delivery.recipient})`,
    );
  }
  await verifyPointerPayload(delivery.pointer, payloadJson);
  const envelope = parsePointerEnvelope(payloadJson, delivery.pointer.messageId);
  return openMail(envelope, recipientAddress, recipientPrivateKey);
}

// --- loading lists for compose/send (hunt 10) ----------------------------

/** Raw URLs of a domain's mail_lists file in its site repo
 *  (backend "gh:<owner>/<repo>"), .zst first like every other
 *  protocol file. Null when the backend is not a gh: repo. */
export function mailListsUrls(backend: string): { zstUrl: string; plainUrl: string } | null {
  const m = /^gh:([^/]+)\/([^/]+)$/.exec(backend);
  if (!m) return null;
  const plainUrl = `${RAW_GITHUB_BASE}/${m[1]}/${m[2]}/main/mail_lists.json`;
  return { zstUrl: plainUrl.replace(/\.json$/, ".json.zst"), plainUrl };
}

/** Injected reads for loadMailListStore (the shell passes its cached
 *  fetcher; tests pass mocks). Null = not there / not readable. */
export interface MailListsIo {
  fetchBytes(url: string): Promise<Uint8Array | null>;
  fetchText(url: string): Promise<string | null>;
}

/** Load the mailing lists for the given recipient domains into one
 *  store, so compose can expand list addresses at send time. Each
 *  domain's lists come from its own site repo's mail_lists.json.zst
 *  (plain mail_lists.json on 404), resolved through the registry by
 *  the caller. A domain that cannot be resolved or has no lists file
 *  contributes no lists — that must never break direct mail to a
 *  person at that domain; a list-looking address there is then
 *  reported as an unknown list by the send plan instead of being
 *  silently dropped. A site repo can only define lists for its own
 *  domain: entries naming another domain are ignored, so one site
 *  cannot hijack another domain's list address. */
export async function loadMailListStore(
  domains: string[],
  resolveBackend: (domain: string) => Promise<string>,
  io: MailListsIo,
): Promise<MailListStore> {
  const store = new MailListStore();
  for (const domain of [...new Set(domains.map((d) => d.toLowerCase()))]) {
    try {
      const urls = mailListsUrls(await resolveBackend(domain));
      if (!urls) continue;
      // Hunt 11: a corrupt .zst used to lose the domain's lists even
      // when a readable plain mail_lists.json sat beside it, and one
      // malformed entry lost every other list in the file. Try the
      // plain form when the .zst does not parse, and keep the entries
      // that do parse (parseMailLists stays strict for callers that
      // want loud validation; loading for compose must not break
      // direct mail or hide the good lists).
      const parseLenient = (raw: unknown): MailingList[] | null => {
        if (typeof raw !== "object" || raw === null) return null;
        const entries = (raw as Record<string, unknown>).lists;
        if (!Array.isArray(entries)) return null;
        const out: MailingList[] = [];
        for (const entry of entries) {
          try {
            out.push(parseMailingList(entry));
          } catch {
            // Skip the malformed entry; keep the rest.
          }
        }
        // Hunt 12: a file whose EVERY entry is malformed is corrupt
        // in effect — returning [] blocked the plain-file fallback
        // hunt 11 added for a corrupt .zst. (A genuinely empty
        // lists array still returns [], no fallback.)
        if (entries.length > 0 && out.length === 0) return null;
        return out;
      };
      let lists: MailingList[] | null = null;
      const bytes = await io.fetchBytes(urls.zstUrl).catch(() => null);
      if (bytes) {
        try {
          lists = parseLenient(await decompressJson(bytes));
        } catch {
          lists = null;
        }
      }
      if (!lists) {
        const text = await io.fetchText(urls.plainUrl).catch(() => null);
        if (text) {
          try {
            lists = parseLenient(JSON.parse(text));
          } catch {
            lists = null;
          }
        }
      }
      for (const list of lists ?? []) {
        if (list.address.toLowerCase().endsWith(`@${domain}`)) store.add(list);
      }
    } catch {
      // No lists known for this domain (see above).
    }
  }
  return store;
}

/** The public raw URL a large-list payload is fetched from, for a
 *  payloadRef of the form "gh:<user>/mail-outbox#<messageId>" (see
 *  outboxPayloadRef). The sender's payload store writes exactly this
 *  path (delivery.createGithubOutboxPayloadStore). Null when the ref
 *  is not in that form. */
export function outboxPayloadUrl(payloadRef: string): string | null {
  const m = /^gh:([^/]+)\/mail-outbox#(.+)$/.exec(payloadRef);
  if (!m) return null;
  return `${RAW_GITHUB_BASE}/${m[1]}/mail-outbox/main/outbox/${encodeURIComponent(m[2] as string)}.json`;
}

/** Turn a pointer delivery + its fetched payload back into the sealed
 *  envelope, for the inbox: the delivery must be addressed to this
 *  recipient and the payload must verify against the pointer (size +
 *  SHA-256 + messageId) before the envelope is trusted. Decryption
 *  stays with the inbox's normal open path — this only unwraps the
 *  pointer, it never decrypts. */
export async function envelopeFromPointerDelivery(
  delivery: PointerDelivery,
  payloadJson: string,
  recipientAddress: MailAddress,
): Promise<EncryptedMailEnvelope> {
  if (delivery.recipient.toLowerCase() !== recipientAddress.toLowerCase()) {
    throw new Error(
      `pointer delivery is not addressed to ${recipientAddress} (it is for ${delivery.recipient})`,
    );
  }
  await verifyPointerPayload(delivery.pointer, payloadJson);
  const envelope = parsePointerEnvelope(payloadJson, delivery.pointer.messageId);
  return envelope;
}
