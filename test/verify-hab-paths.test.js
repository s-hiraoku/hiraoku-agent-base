// Repo paths cited by .claude/skills/verify-hab must exist. Deleted sources
// stayed in this skill until PR #310; CI runs this file with the rest of
// test/*.test.js, so the next deletion fails here instead of in a later pass.
// A retirement note may name a removed path. That permission is per file, and
// only on a line that says the path was retired, removed, or gone, so the same
// path in another file or in a live recipe is still an error. A path that
// exists inside this skill directory (scripts/stack.mjs) is the skill's own file.

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SKILL_DIR = ".claude/skills/verify-hab";
const SKILL_LOCAL_ROOTS = new Set(["scripts"]);
const ROOTS = [
  "src",
  "scripts",
  "test",
  "docs",
  "config",
  "deploy",
  "experiments",
  "verification",
  "packages",
];

// Retirement notes verified on HEAD. Each path is named in that file to record
// that it was removed (ADR-036, ADR-037, ADR-039), not as a recipe to open.
const RETIRED_VERIFY_HAB_PATHS = new Map([
  [
    `${SKILL_DIR}/SKILL.md`,
    new Set([
      "src/server.ts",
      "src/adapter-host",
      "src/a2a",
      "src/host/a2a.ts",
      "src/agent-sdk",
    ]),
  ],
  [`${SKILL_DIR}/features/agent-tools.md`, new Set(["src/reply-watch"])],
  [
    `${SKILL_DIR}/features/arrival-notifier.md`,
    new Set(["scripts/hab-claude-channel.ts"]),
  ],
  [
    `${SKILL_DIR}/features/communication-boundary.md`,
    new Set([
      "src/adapter-host",
      "src/recipient-messages",
      "src/a2a",
      "src/host/a2a.ts",
      "src/task-bridge",
      "src/agent-sdk",
    ]),
  ],
]);

const RETIRED_LINE = /\b(retired|removed|gone)\b/i;
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function normalizeRepoPath(raw) {
  const path = raw.replace(/[),.;:'"`]+$/, "").replace(/\/+$/, "");
  // config/*.local.json is a pattern the skill promises not to read.
  if (path.includes("*") || path.includes("?")) return null;
  const segments = path.split("/");
  if (
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    return null;
  }
  if (!ROOTS.includes(segments[0]) || segments.length < 2) return null;
  return path;
}

function filesUnder(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

function repoRelative(root, file) {
  return relative(root, file).split(sep).join("/");
}

function verifyHabPathReferences(
  root,
  allowlist = RETIRED_VERIFY_HAB_PATHS,
) {
  const skillRoot = join(root, SKILL_DIR);
  const pathRe = new RegExp(
    String.raw`(?:^|[^A-Za-z0-9_@.-])((?:${ROOTS.join("|")})\/[A-Za-z0-9_@.*+-]+(?:\/[A-Za-z0-9_@.*+-]+)*)`,
    "g",
  );
  // stack.mjs joins src("hab/sqlite-registry.ts") onto the repo src tree.
  const srcCallRe = /\bsrc\(\s*["']([^"']+)["']\s*\)/g;
  const mentioned = new Map();
  const missing = [];
  const seenMissing = new Set();
  const note = (file, path) => {
    let paths = mentioned.get(file);
    if (!paths) mentioned.set(file, (paths = new Set()));
    paths.add(path);
  };
  const addMissing = (hit) => {
    const key = `${hit.file}\0${hit.line}\0${hit.path}`;
    if (seenMissing.has(key)) return;
    seenMissing.add(key);
    missing.push(hit);
  };

  for (const file of filesUnder(skillRoot)) {
    const relFile = repoRelative(root, file);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      const refs = [];
      pathRe.lastIndex = 0;
      let match;
      while ((match = pathRe.exec(line))) {
        const path = normalizeRepoPath(match[1]);
        if (path) refs.push(path);
      }
      srcCallRe.lastIndex = 0;
      while ((match = srcCallRe.exec(line))) {
        const path = normalizeRepoPath(`src/${match[1].replace(/^\/+/, "")}`);
        if (path) refs.push(path);
      }
      for (const path of refs) {
        note(relFile, path);
        if (existsSync(join(root, path))) continue;
        if (
          SKILL_LOCAL_ROOTS.has(path.split("/")[0]) &&
          existsSync(join(skillRoot, path))
        ) {
          continue;
        }
        if (allowlist.get(relFile)?.has(path) && RETIRED_LINE.test(line)) continue;
        addMissing({ file: relFile, line: index + 1, path });
      }
    });
  }

  const unused = [];
  for (const [file, paths] of allowlist) {
    const seen = mentioned.get(file) ?? new Set();
    for (const path of [...paths].sort()) {
      if (!seen.has(path)) unused.push({ file, path });
    }
  }
  missing.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.path.localeCompare(b.path),
  );
  unused.sort(
    (a, b) => a.file.localeCompare(b.file) || a.path.localeCompare(b.path),
  );
  return { missing, unused };
}

function describeVerifyHabPathProblems(problems) {
  return [
    ...problems.missing.map(
      (hit) => `${hit.file}:${hit.line} references missing path ${hit.path}`,
    ),
    ...problems.unused.map(
      (hit) =>
        `${hit.file} allowlists ${hit.path}, which this skill does not mention`,
    ),
  ].join("\n");
}

test("verify-hab path references point at files in this repo", () => {
  const problems = verifyHabPathReferences(repoRoot);
  assert.deepEqual(
    problems,
    { missing: [], unused: [] },
    describeVerifyHabPathProblems(problems),
  );
});

test("a missing verify-hab path names the path and the file that mentions it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "verify-hab-paths-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skill = join(root, SKILL_DIR);
  mkdirSync(join(skill, "scripts"), { recursive: true });
  mkdirSync(join(skill, "src"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/kept.ts"), "");
  writeFileSync(join(skill, "scripts/stack.mjs"), "");
  writeFileSync(join(skill, "src/shadow.ts"), "");
  writeFileSync(
    join(skill, "SKILL.md"),
    [
      "use `src/kept.ts` and `scripts/stack.mjs`.",
      "never reads `config/*.local.json`.",
      "retired `src/server.ts` is gone.",
      "open `src/server.ts` for the recipe.",
      'open `src/missing.ts`, `src/shadow.ts`, and src("gone.ts").',
    ].join("\n"),
  );
  const allowlist = new Map([
    [`${SKILL_DIR}/SKILL.md`, new Set(["src/server.ts"])],
  ]);
  const problems = verifyHabPathReferences(root, allowlist);
  assert.deepEqual(problems, {
    missing: [
      { file: `${SKILL_DIR}/SKILL.md`, line: 4, path: "src/server.ts" },
      { file: `${SKILL_DIR}/SKILL.md`, line: 5, path: "src/gone.ts" },
      { file: `${SKILL_DIR}/SKILL.md`, line: 5, path: "src/missing.ts" },
      { file: `${SKILL_DIR}/SKILL.md`, line: 5, path: "src/shadow.ts" },
    ],
    unused: [],
  });
  const message = describeVerifyHabPathProblems(problems);
  assert.match(message, /src\/missing\.ts/);
  assert.match(message, /src\/gone\.ts/);
  assert.match(message, /src\/server\.ts/);
  assert.match(message, new RegExp(`${SKILL_DIR}/SKILL\\.md:5`));
});
