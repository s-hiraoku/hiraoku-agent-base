// Hosts such as claude.ai and Claude Duet keep the inbox page they first read for a
// URI. 0fa5a00 (#285) and a0e3090 (#295) both changed that page and left
// HAB_INBOX_APP_URI at ui://hab/inbox-v1, so the new page never reached a host that
// had already read v1. 1b21554 (#297) bumped the URI afterwards. The hash pin in
// test/hab-inbox-app.test.js does not stop a repeat: the same commit can change the
// expected hash and leave the URI where it is. This check hashes the served page and
// fails until the URI is the next version and every previously served URI is still
// answered.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

export const INBOX_APP_FILE = "src/hab/inbox-app.ts";
const URI_PREFIX = "ui://hab/inbox-v";
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function uriLine(source) {
  const index = source
    .split("\n")
    .findIndex((line) => line.startsWith("export const HAB_INBOX_APP_URI "));
  return index === -1 ? 1 : index + 1;
}

function inboxVersion(uri) {
  if (!uri.startsWith(URI_PREFIX)) return null;
  const rest = uri.slice(URI_PREFIX.length);
  return /^[1-9]\d*$/.test(rest) ? Number(rest) : null;
}

function pageChangedProblem(source, actualUri, fromUri) {
  const fromVersion = inboxVersion(fromUri);
  const nextUri =
    fromVersion === null ? `${URI_PREFIX}<next>` : `${URI_PREFIX}${fromVersion + 1}`;
  return [
    `${INBOX_APP_FILE}:${uriLine(source)}: the inbox page changed and HAB_INBOX_APP_URI is ${actualUri}.`,
    "Hosts such as claude.ai and Claude Duet cache the page they first read for a URI, so this page never reaches a host that already has the old one.",
    `Set HAB_INBOX_APP_URI to ${nextUri} and add ${fromUri} to HAB_INBOX_APP_LEGACY_URIS.`,
    "Changing the hash in test/hab-inbox-app.test.js does not change the URI.",
  ].join(" ");
}

function droppedUriProblem(source, uri) {
  return [
    `${INBOX_APP_FILE}:${uriLine(source)}: ${uri} is no longer served.`,
    "Add it to HAB_INBOX_APP_LEGACY_URIS so a host still holding that URI gets the current page.",
  ].join(" ");
}

export async function loadInboxPage(source) {
  const dir = mkdtempSync(join(tmpdir(), "inbox-uri-"));
  const file = join(dir, "inbox-app.ts");
  writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n');
  writeFileSync(file, source);
  try {
    const loaded = await import(pathToFileURL(file).href);
    const uri = loaded.HAB_INBOX_APP_URI;
    const html = loaded.HAB_INBOX_APP_HTML;
    const legacy = loaded.HAB_INBOX_APP_LEGACY_URIS;
    if (typeof uri !== "string" || typeof html !== "string") {
      throw new Error(
        `${INBOX_APP_FILE} must export string HAB_INBOX_APP_URI and HAB_INBOX_APP_HTML`,
      );
    }
    if (legacy !== undefined) {
      if (!Array.isArray(legacy) || legacy.some((item) => typeof item !== "string")) {
        throw new Error(
          `${INBOX_APP_FILE} HAB_INBOX_APP_LEGACY_URIS must be an array of URI strings`,
        );
      }
    }
    return {
      uri,
      html,
      legacy: legacy === undefined ? [] : [...legacy],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export async function inboxUriProblems(nextSource, baseSource) {
  const next = await loadInboxPage(nextSource);
  const base = await loadInboxPage(baseSource);
  const problems = [];
  if (sha256(next.html) !== sha256(base.html)) {
    const fromVersion = inboxVersion(base.uri);
    const expected =
      fromVersion === null ? null : `${URI_PREFIX}${fromVersion + 1}`;
    if (next.uri !== expected) {
      problems.push(pageChangedProblem(nextSource, next.uri, base.uri));
    }
  }
  const served = new Set([next.uri, ...next.legacy]);
  const seen = new Set();
  for (const uri of [base.uri, ...base.legacy]) {
    if (seen.has(uri)) continue;
    seen.add(uri);
    if (!served.has(uri)) problems.push(droppedUriProblem(nextSource, uri));
  }
  return problems;
}

function branchRef(cwd) {
  for (const ref of ["origin/main", "main"]) {
    try {
      git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return ref;
    } catch {
      // The other ref may still name the base branch.
    }
  }
  throw new Error(
    "inbox URI check needs origin/main or main to find the page this branch started from",
  );
}

// On a branch, judge the working tree against the branch point. On the tip of the
// base branch, a clean tree is that commit, so judge the commit against its parent;
// an uncommitted edit of the page is judged against the commit it edits.
function baselineSources(cwd) {
  const head = git(cwd, ["rev-parse", "HEAD"]).trim();
  const point = git(cwd, ["merge-base", head, branchRef(cwd)]).trim();
  const work = readFileSync(join(cwd, INBOX_APP_FILE), "utf8");
  if (point !== head) {
    return { work, base: git(cwd, ["show", `${point}:${INBOX_APP_FILE}`]) };
  }
  const committed = git(cwd, ["show", `${head}:${INBOX_APP_FILE}`]);
  if (work !== committed) return { work, base: committed };
  try {
    const parent = git(cwd, ["rev-parse", `${head}^`]).trim();
    return { work, base: git(cwd, ["show", `${parent}:${INBOX_APP_FILE}`]) };
  } catch {
    return { work, base: committed };
  }
}

export async function problemsInWorkingTree(cwd = repoRoot) {
  const { work, base } = baselineSources(cwd);
  return inboxUriProblems(work, base);
}

export async function problemsAt(rev, cwd = repoRoot) {
  return inboxUriProblems(
    git(cwd, ["show", `${rev}:${INBOX_APP_FILE}`]),
    git(cwd, ["show", `${rev}^:${INBOX_APP_FILE}`]),
  );
}
