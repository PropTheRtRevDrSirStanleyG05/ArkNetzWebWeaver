// ArkNetzWebWeaver — protocol mail compose (Phase 1).
// READINESS-PARITY.md §3 MUST: To, CC, BCC, Reply All, subject, body,
// attachments (Zstd compressed, encrypted), drafts saved locally.
//
// Address validation is for user@custom.domain: the local part and
// the domain must be well-formed (isValidDomain from types.ts), and
// external-provider domains (Gmail/Outlook/...) are rejected with a
// plain-language reason — mail is protocol-native only, and compose
// is where that boundary is enforced, not hidden.

import { isValidDomain } from "../types.js";
import {
  importPublicKey,
  newMessageId,
  newThreadId,
  sealMail,
  type EnvelopeRecipient,
} from "./crypto.js";
import { replyAllRecipients } from "./inbox.js";
import { isLargeList, type MailListStore } from "./lists.js";
import { MAIL_DRAFTS_STORE, openMailDb } from "./mail-db.js";
import type { ContactEntry } from "./types.js";
import {
  EXTERNAL_MAIL_DOMAINS,
  MAX_ATTACHMENT_BYTES,
  MAX_BODY_CHARS,
  MAX_TOTAL_ATTACHMENT_BYTES,
  type EncryptedMailEnvelope,
  type MailAddress,
  type MailAttachment,
  type MailKeypair,
  type MailPlaintext,
} from "./types.js";

/** Validate one protocol mail address. Returns an error string, or
 *  null when the address is usable. */
export function validateMailAddress(address: string): string | null {
  const trimmed = address.trim();
  if (!trimmed) return "address is empty";
  if (trimmed !== trimmed.toLowerCase()) {
    return `address must be lowercase: ${trimmed}`;
  }
  const parts = trimmed.split("@");
  if (parts.length !== 2) return `address must be user@custom.domain: ${trimmed}`;
  const [local, domain] = parts as [string, string];
  if (!/^[a-z0-9._%+-]+$/.test(local) || local.length > 64) {
    return `invalid local part in address: ${trimmed}`;
  }
  if (!isValidDomain(domain)) {
    return `invalid domain in address: ${trimmed}`;
  }
  if (EXTERNAL_MAIL_DOMAINS.includes(domain)) {
    return (
      `cannot send to ${trimmed}: ArkNetz mail is protocol-native only ` +
      `and cannot email Gmail, Outlook or any other outside address. The recipient needs an ArkNetz address (user@custom.domain).`
    );
  }
  return null;
}

export interface MailDraft {
  draftId: string;
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  subject: string;
  body: string;
  attachments: MailAttachment[];
  /** Present when this draft is a reply (keeps the thread). */
  threadId?: string;
  /** Message id being replied to, when this is a reply. */
  inReplyTo?: string;
  updatedAt: number;
}

export function newDraft(from: MailAddress): MailDraft {
  return {
    draftId: `draft-${newMessageId()}`,
    from,
    to: [],
    cc: [],
    bcc: [],
    subject: "",
    body: "",
    attachments: [],
    updatedAt: Date.now(),
  };
}

/** Validate a whole draft for sending. Returns every problem found
 *  (empty list = sendable). */
export function validateDraft(draft: MailDraft): string[] {
  const errors: string[] = [];
  const fromError = validateMailAddress(draft.from);
  if (fromError) errors.push(`From: ${fromError}`);
  if (draft.to.length === 0 && draft.cc.length === 0 && draft.bcc.length === 0) {
    errors.push("Add at least one recipient (To, CC or BCC).");
  }
  const seen = new Set<string>();
  for (const [label, list] of [
    ["To", draft.to],
    ["CC", draft.cc],
    ["BCC", draft.bcc],
  ] as const) {
    for (const addr of list) {
      const err = validateMailAddress(addr);
      if (err) errors.push(`${label}: ${err}`);
      const lower = addr.toLowerCase();
      if (seen.has(lower)) errors.push(`${label}: ${addr} is listed more than once.`);
      seen.add(lower);
    }
  }
  if (!draft.subject.trim()) errors.push("Add a subject.");
  if (draft.body.length > MAX_BODY_CHARS) {
    errors.push(`Body is too long (${draft.body.length} chars, max ${MAX_BODY_CHARS}).`);
  }
  let total = 0;
  for (const a of draft.attachments) {
    if (a.data.length > MAX_ATTACHMENT_BYTES) {
      errors.push(
        `Attachment ${a.filename} is too large (${a.data.length} bytes, max ${MAX_ATTACHMENT_BYTES}).`,
      );
    }
    total += a.data.length;
  }
  if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
    errors.push(
      `Attachments total ${total} bytes, over the ${MAX_TOTAL_ATTACHMENT_BYTES}-byte limit.`,
    );
  }
  return errors;
}

/** Draft store interface (autosave target). Memory store for tests;
 *  IndexedDB store for the app. */
export interface DraftStore {
  list(): Promise<MailDraft[]>;
  get(draftId: string): Promise<MailDraft | undefined>;
  put(draft: MailDraft): Promise<void>;
  remove(draftId: string): Promise<void>;
}

export function createMemoryDraftStore(): DraftStore {
  const map = new Map<string, MailDraft>();
  return {
    async list() {
      return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async get(draftId) {
      return map.get(draftId);
    },
    async put(draft) {
      map.set(draft.draftId, draft);
    },
    async remove(draftId) {
      map.delete(draftId);
    },
  };
}

const IDB_DRAFT_STORE = MAIL_DRAFTS_STORE;

export function createIndexedDBDraftStore(): DraftStore {
  if (typeof indexedDB === "undefined") {
    throw new Error("IndexedDB is not available in this environment");
  }
  // Hunt 6 (R4): one shared opener for `arknetz-mail` (mail-db.ts) —
  // the inbox and draft stores live in the same database, so opening
  // here must never strand the messages store (or vice versa).
  const open = (): Promise<IDBDatabase> => openMailDb();
  const withStore = async <T>(
    mode: IDBTransactionMode,
    fn: (s: IDBObjectStore) => Promise<T>,
  ): Promise<T> => {
    const db = await open();
    try {
      return await fn(db.transaction(IDB_DRAFT_STORE, mode).objectStore(IDB_DRAFT_STORE));
    } finally {
      db.close();
    }
  };
  const req = <T>(r: IDBRequest<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  return {
    async list() {
      const rows = await withStore("readonly", (s) =>
        req(s.getAll() as IDBRequest<MailDraft[]>),
      );
      return rows.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async get(draftId) {
      return withStore("readonly", (s) => req(s.get(draftId) as IDBRequest<MailDraft | undefined>));
    },
    async put(draft) {
      await withStore("readwrite", async (s) => {
        await req(s.put(draft) as unknown as IDBRequest<IDBValidKey>);
      });
    },
    async remove(draftId) {
      await withStore("readwrite", async (s) => {
        await req(s.delete(draftId) as unknown as IDBRequest<undefined>);
      });
    },
  };
}

/** Autosave a draft (call on every edit — the store write is cheap
 *  and local; the coordinator debounces the calls). Returns the
 *  saved draft with an updated timestamp. */
export async function saveDraft(store: DraftStore, draft: MailDraft): Promise<MailDraft> {
  const saved: MailDraft = { ...draft, updatedAt: Date.now() };
  await store.put(saved);
  return saved;
}

/** Fields the compose form edits, as read from the panel inputs. */
export interface ComposeFields {
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  subject: string;
  body: string;
}

/** Build the draft the panel saves/sends from the form fields,
 *  REUSING the draft already being composed when there is one.
 *  Hunt 7 (draftId): the old panel handlers called newDraft() on
 *  every Save/Send click, so saving twice stored two identical rows
 *  under two ids — the store keys by draftId, so re-saving the same
 *  draft must keep its id. A null `existing` (a fresh compose, or
 *  one whose draft was resolved by a send) mints a fresh id, so a
 *  genuinely new draft still gets a new row. */
export function draftWithFields(
  existing: MailDraft | null,
  from: MailAddress,
  fields: ComposeFields,
): MailDraft {
  const base = existing ?? newDraft(from);
  return { ...base, from, ...fields };
}

/** Restore a draft on reopen (returns undefined when it is gone). */
export async function restoreDraft(
  store: DraftStore,
  draftId: string,
): Promise<MailDraft | undefined> {
  return store.get(draftId);
}

/** Start a reply draft from a decrypted message (keeps the thread;
 *  subject gets a single "Re: " prefix). */
export function replyDraft(
  original: MailPlaintext,
  replier: MailAddress,
  replyAll: boolean,
): MailDraft {
  const draft = newDraft(replier);
  draft.threadId = original.threadId;
  draft.inReplyTo = original.messageId;
  draft.subject = original.subject.toLowerCase().startsWith("re:")
    ? original.subject
    : `Re: ${original.subject}`;
  if (replyAll) {
    const { to, cc } = replyAllRecipients(original, replier);
    draft.to = to;
    draft.cc = cc;
  } else {
    draft.to = [original.from];
  }
  draft.body = `\n\n— On ${new Date(original.sentAt).toLocaleString()}, ${original.from} wrote:\n${original.body
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n")}\n`;
  return draft;
}

/** Seal a validated draft into an envelope. `resolveKey` maps each
 *  recipient address to its published public key (contacts directory);
 *  a recipient with no published key is a hard error — the mail is
 *  NOT sent half-encrypted. The sender is NOT a recipient (their own
 *  copy goes to Sent by storing the sealed envelope locally). BCC
 *  recipients get a wrapped key but are stripped from the plaintext
 *  header — sealMail enforces the split. */
export async function buildMailFromDraft(
  draft: MailDraft,
  senderKeypair: MailKeypair,
  resolveKey: (address: MailAddress) => Promise<ContactEntry | undefined>,
  sentAt = Date.now(),
): Promise<EncryptedMailEnvelope> {
  const errors = validateDraft(draft);
  if (errors.length > 0) {
    throw new Error(`cannot send draft: ${errors.join(" ")}`);
  }
  const allRecipients = [...draft.to, ...draft.cc, ...draft.bcc];
  const recipients: EnvelopeRecipient[] = [];
  for (const address of allRecipients) {
    const contact = await resolveKey(address);
    if (!contact) {
      throw new Error(
        `no public key for ${address} in the contacts directory — cannot encrypt mail to them`,
      );
    }
    recipients.push({
      address,
      publicKey: await importPublicKey(contact.publicKeyJwk),
    });
  }
  const plain: MailPlaintext = {
    version: "arknetz-mail/1",
    messageId: newMessageId(),
    threadId: draft.threadId ?? newThreadId(),
    from: draft.from,
    to: [...draft.to],
    cc: [...draft.cc],
    subject: draft.subject.trim(),
    body: draft.body,
    sentAt,
    attachments: draft.attachments.map((a) => ({ ...a })),
  };
  if (senderKeypair.address.toLowerCase() !== draft.from.toLowerCase()) {
    throw new Error(
      `draft From (${draft.from}) does not match the signing-in account (${senderKeypair.address})`,
    );
  }
  return sealMail(plain, recipients, [...draft.bcc]);
}

// --- mailing lists in compose/send (hunt 10) -----------------------------
//
// Hunt 9 finding: MailListStore.expandRecipients and
// MailDelivery.deliverLargeList had no callers in src/ — mailing lists
// were library-only. planMailSend is the wiring point: the shell loads
// the recipient domains' lists (lists.loadMailListStore), plans the
// send here, shows previewCopy before sending, and then either sends
// the expanded draft through the normal path (small), stores the
// payload once and delivers pointers (large), or refuses plainly
// (unknown list — nobody is silently missed).

/** One list address found in a draft field, and who it expands to
 *  (the members who will actually receive the mail through it:
 *  the sender and anyone already addressed in an earlier field are
 *  not counted twice). */
export interface ListExpansion {
  list: MailAddress;
  name: string;
  field: "to" | "cc" | "bcc";
  members: MailAddress[];
}

export interface MailSendPlan {
  /** direct: no list addresses — send the draft exactly as written.
   *  expanded: lists expanded, normal per-recipient delivery.
   *  large: expanded recipient count reached the large-list
   *  threshold — store the payload once, deliver pointers.
   *  unknown-lists: a list-looking address is not a known list —
   *  refuse the send (previewCopy says why) and keep the draft.
   *  no-recipients: every list expanded to nobody (empty, or only
   *  the sender) — refuse the send the same way (hunt 11; it used
   *  to plan an "expanded" send to 0 people). */
  kind: "direct" | "expanded" | "large" | "unknown-lists" | "no-recipients";
  /** The draft to seal/send: list addresses replaced by their
   *  members, field by field (a BCC list stays BCC, so its members
   *  stay hidden from the other recipients). For "direct" this is
   *  the original draft, unchanged. The draftId never changes, so
   *  draft save/send/remove behaviour is preserved. */
  draft: MailDraft;
  expansions: ListExpansion[];
  unknownLists: MailAddress[];
  /** Every recipient after expansion, deduped, sender excluded. */
  recipients: MailAddress[];
  recipientCount: number;
  /** Plain-words copy for the compose panel / status line: who the
   *  mail will go to, or why it will not send. Null for a direct
   *  send, where there is nothing extra to say. */
  previewCopy: string | null;
}

function peopleCopy(count: number): string {
  return `${count} ${count === 1 ? "person" : "people"}`;
}

function nameListCopy(addresses: MailAddress[]): string {
  const shown = addresses.slice(0, 10);
  const rest = addresses.length - shown.length;
  return shown.join(", ") + (rest > 0 ? `, and ${rest} more` : "");
}

/** Plan a send against the known mailing lists. Pure: no network, no
 *  sealing — the shell does those with the plan this returns. */
export function planMailSend(draft: MailDraft, store: MailListStore): MailSendPlan {
  const expansions: ListExpansion[] = [];
  const unknownLists: MailAddress[] = [];
  const seen = new Set<string>([draft.from.toLowerCase()]);
  const expandedFields: Record<"to" | "cc" | "bcc", MailAddress[]> = {
    to: [],
    cc: [],
    bcc: [],
  };
  for (const field of ["to", "cc", "bcc"] as const) {
    const addresses = draft[field];
    const { recipients, unknownLists: unknown } = store.expandRecipients(
      addresses,
      draft.from,
    );
    for (const u of unknown) {
      if (!unknownLists.some((x) => x.toLowerCase() === u.toLowerCase())) {
        unknownLists.push(u);
      }
    }
    for (const address of addresses) {
      const list = store.lookup(address);
      if (!list) continue;
      // The same list named again (another field, or twice in one)
      // is one expansion — hunt 11: it used to add a second entry
      // whose members were all already seen, previewing as the list
      // "will go to 0 people".
      if (expansions.some((e) => e.list.toLowerCase() === list.address.toLowerCase())) {
        continue;
      }
      // Members through any nested lists, not just the top level.
      const members = store
        .expandList(list.address)
        .members.filter(
          (m) => m.toLowerCase() !== draft.from.toLowerCase() && !seen.has(m.toLowerCase()),
        );
      expansions.push({ list: list.address, name: list.name, field, members });
      for (const m of members) seen.add(m.toLowerCase());
    }
    for (const recipient of recipients) {
      const key = recipient.toLowerCase();
      if (seen.has(key) && !expandedFields[field].includes(recipient)) {
        // Already addressed via an earlier field (or as a list member
        // above): one copy is enough, in the earliest field.
        if (![...expandedFields.to, ...expandedFields.cc, ...expandedFields.bcc].includes(recipient)) {
          expandedFields[field].push(recipient);
        }
        continue;
      }
      seen.add(key);
      expandedFields[field].push(recipient);
    }
  }
  const recipients = [...expandedFields.to, ...expandedFields.cc, ...expandedFields.bcc];
  const recipientCount = recipients.length;

  if (unknownLists.length > 0) {
    const names = unknownLists.join(", ");
    return {
      kind: "unknown-lists",
      draft,
      expansions,
      unknownLists,
      recipients,
      recipientCount,
      previewCopy:
        `We could not find a mailing list called ${names}. ` +
        `Check the address, or remove it — the message will not send while it is there, so nobody is silently missed.`,
    };
  }
  if (expansions.length === 0) {
    return {
      kind: "direct",
      draft,
      expansions,
      unknownLists,
      recipients: [...draft.to, ...draft.cc, ...draft.bcc],
      recipientCount: draft.to.length + draft.cc.length + draft.bcc.length,
      previewCopy: null,
    };
  }
  const expandedDraft: MailDraft = { ...draft, ...expandedFields };
  if (recipientCount === 0) {
    const names = expansions.map((e) => e.list).join(", ");
    return {
      kind: "no-recipients",
      draft,
      expansions,
      unknownLists,
      recipients,
      recipientCount,
      previewCopy:
        `${names} ${expansions.length === 1 ? "is a mailing list" : "are mailing lists"}, ` +
        `but nobody would receive this message — the list is empty, or you are its only member. ` +
        `Add a recipient, or remove the list — the message will not send to nobody.`,
    };
  }
  const large = isLargeList(recipientCount);
  const parts = expansions.map((e) =>
    e.members.length > 0
      ? `${e.list} is a mailing list — it will go to ${peopleCopy(e.members.length)}: ${nameListCopy(e.members)}.`
      : `${e.list} is a mailing list, but it adds no recipients here (everyone on it is you, or is already addressed).`,
  );
  parts.push(`In total this message will go to ${peopleCopy(recipientCount)}.`);
  if (large) {
    parts.push(
      "Because that is a large list, the encrypted message is stored once in your public mail-outbox repo " +
        "(still encrypted — only the recipients can open it) and each person gets a small pointer to it in their GitHub inbox.",
    );
  }
  return {
    kind: large ? "large" : "expanded",
    draft: expandedDraft,
    expansions,
    unknownLists,
    recipients,
    recipientCount,
    previewCopy: parts.join(" "),
  };
}
