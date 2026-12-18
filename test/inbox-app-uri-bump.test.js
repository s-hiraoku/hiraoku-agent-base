// See test/inbox-app-uri-bump.js. The hash pin in test/hab-inbox-app.test.js records
// the current page; this file fails when a page change does not take the next URI.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  HAB_INBOX_APP_HTML,
  HAB_INBOX_APP_LEGACY_URIS,
  HAB_INBOX_APP_URI,
} from "../src/hab/inbox-app.ts";
import {
  INBOX_APP_FILE,
  inboxUriProblems,
  loadInboxPage,
  problemsAt,
  problemsInWorkingTree,
} from "./inbox-app-uri-bump.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// 0fa5a00 (#285) drew the ChatGPT loading state on v1. a0e3090 (#295) changed the
// page again and hosts that had cached v1 never saw it. 1b21554 (#297) is the bump
// to v2. 0dc81a0 (#299) and 7cd7497 (#335) bumped with the page change.
const CHATGPT_PAGE_SAME_URI = "0fa5a004f31a60cd78f3ba30868f04887595214a";
const AMBIENT_PAGE_SAME_URI = "a0e30903d5fea3553ca6c803778a23e30f38c4de";
const BUMPED_TO_V2 = "1b2155498211fcbcb0b4ee6023c4aaccb31bbd6d";
const BUMPED_TO_V3 = "0dc81a0067fad3b292be9abd856afed0d1364533";
const BUMPED_TO_V4 = "7cd7497690ea705cc00ed95a80e47836bc626a8b";

function stayedOn(line, actualUri, nextUri, fromUri = actualUri) {
  return [
    `${INBOX_APP_FILE}:${line}: the inbox page changed and HAB_INBOX_APP_URI is ${actualUri}.`,
    "Hosts such as claude.ai and Claude Duet cache the page they first read for a URI, so this page never reaches a host that already has the old one.",
    `Set HAB_INBOX_APP_URI to ${nextUri} and add ${fromUri} to HAB_INBOX_APP_LEGACY_URIS.`,
    "Changing the hash in test/hab-inbox-app.test.js does not change the URI.",
  ].join(" ");
}

function currentSource() {
  return readFileSync(join(repoRoot, INBOX_APP_FILE), "utf8");
}

test("the check hashes the page the module serves", async () => {
  const page = await loadInboxPage(currentSource());
  assert.equal(page.uri, HAB_INBOX_APP_URI);
  assert.deepEqual(page.legacy, [...HAB_INBOX_APP_LEGACY_URIS]);
  assert.equal(page.html, HAB_INBOX_APP_HTML);
});

test("the working tree bumps the inbox URI when its page changes", async () => {
  assert.deepEqual(await problemsInWorkingTree(), []);
});

test("0fa5a00 changed the page and left the URI at v1", async () => {
  assert.deepEqual(await problemsAt(CHATGPT_PAGE_SAME_URI), [
    stayedOn(18, "ui://hab/inbox-v1", "ui://hab/inbox-v2"),
  ]);
});

test("a0e3090 changed the page again and left the URI at v1", async () => {
  assert.deepEqual(await problemsAt(AMBIENT_PAGE_SAME_URI), [
    stayedOn(22, "ui://hab/inbox-v1", "ui://hab/inbox-v2"),
  ]);
});

test("the v2, v3 and v4 bumps keep every URI a host might still hold", async () => {
  assert.deepEqual(await problemsAt(BUMPED_TO_V2), []);
  assert.deepEqual(await problemsAt(BUMPED_TO_V3), []);
  assert.deepEqual(await problemsAt(BUMPED_TO_V4), []);
});

test("editing the hash pin's page without a new URI still fails", async () => {
  const base = currentSource();
  const changed = base.replace(
    "<title>HAB 受信箱</title>",
    "<title>HAB 受信箱 </title>",
  );
  assert.notEqual(changed, base);
  assert.deepEqual(await inboxUriProblems(changed, base), [
    stayedOn(30, "ui://hab/inbox-v4", "ui://hab/inbox-v5"),
  ]);
});

test("the next URI, with the previous one still served, passes", async () => {
  const base = currentSource();
  const bumped = base
    .replace(
      'export const HAB_INBOX_APP_URI = "ui://hab/inbox-v4";',
      'export const HAB_INBOX_APP_URI = "ui://hab/inbox-v5";',
    )
    .replace(
      'Object.freeze([\n  "ui://hab/inbox-v1",',
      'Object.freeze([\n  "ui://hab/inbox-v1",\n  "ui://hab/inbox-v4",',
    )
    .replace("<title>HAB 受信箱</title>", "<title>HAB 受信箱 </title>");
  assert.deepEqual(await inboxUriProblems(bumped, base), []);
});

test("a page change that skips a version still names the next URI", async () => {
  const base = currentSource();
  const skipped = base
    .replace(
      'export const HAB_INBOX_APP_URI = "ui://hab/inbox-v4";',
      'export const HAB_INBOX_APP_URI = "ui://hab/inbox-v6";',
    )
    .replace(
      'Object.freeze([\n  "ui://hab/inbox-v1",',
      'Object.freeze([\n  "ui://hab/inbox-v1",\n  "ui://hab/inbox-v4",',
    )
    .replace("<title>HAB 受信箱</title>", "<title>HAB 受信箱 </title>");
  assert.deepEqual(await inboxUriProblems(skipped, base), [
    stayedOn(30, "ui://hab/inbox-v6", "ui://hab/inbox-v5", "ui://hab/inbox-v4"),
  ]);
});

test("dropping a URI a host may still hold fails and names that URI", async () => {
  const base = currentSource();
  const dropped = base.replace('  "ui://hab/inbox-v1",\n', "");
  assert.deepEqual(await inboxUriProblems(dropped, base), [
    [
      `${INBOX_APP_FILE}:30: ui://hab/inbox-v1 is no longer served.`,
      "Add it to HAB_INBOX_APP_LEGACY_URIS so a host still holding that URI gets the current page.",
    ].join(" "),
  ]);
});
