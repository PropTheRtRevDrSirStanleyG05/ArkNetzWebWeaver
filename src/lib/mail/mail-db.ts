// ArkNetzWebWeaver — the one IndexedDB database for protocol mail.
//
// Hunt 6 (R4): `arknetz-mail` used to be opened by TWO modules at
// version 1 with different single stores — inbox.ts created only
// `messages`, compose.ts only `drafts`. IndexedDB runs
// `onupgradeneeded` only on a version bump, so whichever module opened
// the database first won and the other store never existed: the Mail
// panel render opens the inbox first, so every draft save (including
// the send-first save the panel promises) threw NotFoundError in a
// fresh profile. Both modules now open through here, at version 2,
// and the upgrade creates whichever store is missing — a v1 database
// created by either opener gains the other store on first open, a
// fresh profile gets both, and existing rows are untouched (stores
// are only ever added, never dropped or cleared).
//
// Licence: MIT. No new dependencies.

/** The single mail database. */
export const MAIL_DB_NAME = "arknetz-mail";
/** v2: v1 had a single store per opener (see above); v2 holds both. */
export const MAIL_DB_VERSION = 2;
/** Stored mail, keyed by messageId, with a `folder` index. */
export const MAIL_MESSAGES_STORE = "messages";
/** Saved drafts, keyed by draftId. */
export const MAIL_DRAFTS_STORE = "drafts";

/** Open the mail database, creating any missing store. Throws cleanly
 *  where IndexedDB does not exist (Node/tests). */
export function openMailDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    throw new Error("IndexedDB is not available in this environment");
  }
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(MAIL_DB_NAME, MAIL_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(MAIL_MESSAGES_STORE)) {
        const store = db.createObjectStore(MAIL_MESSAGES_STORE, {
          keyPath: "messageId",
        });
        store.createIndex("folder", "folder", { unique: false });
      }
      if (!db.objectStoreNames.contains(MAIL_DRAFTS_STORE)) {
        db.createObjectStore(MAIL_DRAFTS_STORE, { keyPath: "draftId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
