// Bug hunt 11 coordinator follow-through tests.
// Sibling-reported: isMasterAdmin / "(Master)" label were
// case-sensitive, so a differently-cased master login lost the
// Master Admin Badge while the Moderation panel (fixed in hunt 11
// panels-b) showed. GitHub logins are case-insensitive.
import test from "node:test";
import assert from "node:assert/strict";
import {
  AccountKeyring,
  addGithubAccount,
  createMemoryKeyringStore,
} from "../src/lib/network/accounts.js";
import { MASTER_GITHUB_USER } from "../src/lib/config.js";

test("hunt 11: Master Admin Badge survives login case differences", async () => {
  const keyring = new AccountKeyring(createMemoryKeyringStore());
  await keyring.unlock("correct horse battery staple");
  await keyring.addAccount(
    "github",
    { id: "master", label: "Master", username: MASTER_GITHUB_USER.toLowerCase() },
    { kind: "token", token: "t1" },
  );
  assert.equal(keyring.isMasterAdmin(), true);
  await keyring.addAccount(
    "github",
    { id: "alt", label: "Alt", username: "someone-else" },
    { kind: "token", token: "t2" },
  );
  await keyring.switchAll({ github: "alt" });
  assert.equal(keyring.isMasterAdmin(), false);
});

test("hunt 11: addGithubAccount labels a differently-cased master login", async () => {
  const keyring = new AccountKeyring(createMemoryKeyringStore());
  await keyring.unlock("correct horse battery staple");
  const account = await addGithubAccount(
    keyring,
    { login: MASTER_GITHUB_USER.toUpperCase() },
    "t1",
  );
  assert.match(account.label, /\(Master\)$/);
  assert.equal(keyring.isMasterAdmin(), true);
});
