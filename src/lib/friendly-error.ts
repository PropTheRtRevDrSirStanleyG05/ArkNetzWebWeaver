// ArkNetzWebWeaver — one friendly-error rule for every user-visible
// status line (hunt 6, sweep B).
//
// Hunt 5 fixed individual messages (sign-in, Wayback); the sweep found
// the same bare-error shape in a dozen other places: catch blocks that
// showed `err.message` verbatim, so a browser `TypeError: Failed to
// fetch`, a bare reason code (`media-unavailable`, `ia_not_linked`),
// or a library exception landed in the UI with no what/why/next-step.
//
// Rule: a thrown value becomes user-facing copy only through here.
// - Bare network failures ("Failed to fetch", "Load failed", DNS /
//   timeout codes) become "Couldn't reach <service> — check your
//   connection and try again." The service name is the caller's, so
//   the sentence stays specific ("Couldn't reach GitHub", "Couldn't
//   reach the Internet Archive").
// - "IndexedDB is not available" becomes the storage sentence.
// - Bare reason codes (one lowercase token, e.g. `media-unavailable`)
//   and raw JS exception shapes (TypeError / "Cannot read property…"
//   / "…is not a function") become a plain retry sentence — the raw
//   text is never shown, because it names no action the user can take.
// - Anything else passes through unchanged: most internal errors are
//   already plain-English sentences written for the user, and
//   rewriting them would lose the specific reason.
//
// Licence: MIT. No new dependencies.

const NETWORK_BARE =
  /failed to fetch|load failed|networkerror|network request failed|fetch failed|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|timed out|ERR_NETWORK|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION/i;

const RAW_EXCEPTION =
  /^(TypeError|ReferenceError|SyntaxError|RangeError):|Cannot read propert|is not a function|is not defined|undefined is not|Unexpected token|Failed to execute|Converting circular structure|Maximum call stack size exceeded/i;

/** Any `*Error:`-named exception (QuotaExceededError, NotAllowedError,
 *  SecurityError, … — hunt 9): the name is a browser diagnostic, not
 *  something the user can act on, so it becomes the retry sentence
 *  like the other raw shapes. Internal plain-English errors never
 *  take this shape, so they still pass through unchanged. */
const ERROR_NAME_PREFIX = /^[A-Za-z][A-Za-z0-9]*Error:/;

const BARE_CODE = /^[a-z][a-z0-9_-]{2,40}$/;

/** Turn a thrown value into copy safe for a status line. `service` is
 *  the plain-English name of what was being reached ("GitHub", "the
 *  Internet Archive", "mail delivery", "the vault"). */
export function friendlyErrorMessage(err: unknown, service: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const msg = raw.replace(/^Error:\s*/, "").trim();
  if (!msg) {
    return `Something went wrong reaching ${service} — check your connection and try again.`;
  }
  if (NETWORK_BARE.test(msg)) {
    return `Couldn't reach ${service} — check your connection and try again.`;
  }
  if (/IndexedDB is not available/.test(msg)) {
    return `This device's local storage isn't available, so this couldn't be saved on this device — try reloading the app.`;
  }
  if (RAW_EXCEPTION.test(msg) || ERROR_NAME_PREFIX.test(msg) || BARE_CODE.test(msg)) {
    return `Something went wrong with ${service} — try again; if it keeps happening, restart the app.`;
  }
  return msg;
}
