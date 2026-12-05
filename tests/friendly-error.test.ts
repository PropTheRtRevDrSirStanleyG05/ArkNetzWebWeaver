// Tests: hunt 6 sweep B — the one friendly-error rule for every
// user-visible status line. A bare browser/network error must never
// reach the UI verbatim, and a bare reason code must never stand
// alone with no next step.
import test from "node:test";
import assert from "node:assert/strict";
import { friendlyErrorMessage } from "../src/lib/friendly-error.js";

test("friendly-error: bare network failures become couldn't-reach + retry", () => {
  for (const raw of ["Failed to fetch", "TypeError: Failed to fetch", "Load failed", "NetworkError", "Network request failed", "fetch failed", "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT"]) {
    const out = friendlyErrorMessage(new Error(raw), "GitHub");
    assert.equal(out, "Couldn't reach GitHub — check your connection and try again.", raw);
    assert.doesNotMatch(out, /Failed to fetch|TypeError|ECONN|ENOTFOUND|ETIMEDOUT/);
  }
});

test("friendly-error: the service name stays specific", () => {
  assert.match(friendlyErrorMessage(new Error("Failed to fetch"), "the Internet Archive"), /Internet Archive/);
  assert.match(friendlyErrorMessage(new Error("Failed to fetch"), "mail delivery"), /mail delivery/);
});

test("friendly-error: plain-English messages pass through unchanged", () => {
  const msg = "Sign in with GitHub first to send mail.";
  assert.equal(friendlyErrorMessage(new Error(msg), "mail delivery"), msg);
  const msg2 = "Wrong passphrase — the stored IA keys were not decrypted. Try again.";
  assert.equal(friendlyErrorMessage(new Error(msg2), "the Internet Archive account"), msg2);
});

test("friendly-error: bare reason codes become a retry sentence, never the code", () => {
  assert.doesNotMatch(friendlyErrorMessage(new Error("media-unavailable"), "the call"), /media-unavailable/);
  assert.match(friendlyErrorMessage(new Error("media-unavailable"), "the call"), /try again/);
  assert.doesNotMatch(friendlyErrorMessage("ia_not_linked", "the upload"), /ia_not_linked/);
});

test("friendly-error: raw JS exception shapes never leak", () => {
  const out = friendlyErrorMessage(new TypeError("Cannot read properties of undefined (reading 'x')"), "the vault");
  assert.doesNotMatch(out, /Cannot read properties|TypeError/);
  assert.match(out, /try again/);
  assert.doesNotMatch(friendlyErrorMessage(new Error("IndexedDB is not available in this environment"), "local storage"), /IndexedDB is not available in this environment/);
  assert.match(friendlyErrorMessage(new Error("IndexedDB is not available in this environment"), "local storage"), /local storage/i);
});

test("friendly-error: empty / missing errors still say what to do", () => {
  assert.match(friendlyErrorMessage(new Error(""), "GitHub"), /try again/);
  assert.match(friendlyErrorMessage(undefined, "GitHub"), /try again/);
});

test("hunt 9: any *Error-named exception becomes a retry sentence, not the raw name", () => {
  for (const raw of [
    "QuotaExceededError: The quota has been exceeded.",
    "NotAllowedError: Permission denied",
    "SecurityError: The operation is insecure.",
  ]) {
    const out = friendlyErrorMessage(new Error(raw), "local storage");
    assert.doesNotMatch(out, /QuotaExceededError|NotAllowedError|SecurityError|Permission denied|quota has been exceeded/i, raw);
    assert.match(out, /try again/);
  }
});

test("hunt 9: raw JS engine phrasings (circular structure, stack overflow) never leak", () => {
  const out = friendlyErrorMessage(new Error("Converting circular structure to JSON"), "compression");
  assert.doesNotMatch(out, /Converting circular structure/);
  assert.match(out, /try again/);
  const out2 = friendlyErrorMessage(new Error("Maximum call stack size exceeded"), "compression");
  assert.doesNotMatch(out2, /Maximum call stack/);
});
