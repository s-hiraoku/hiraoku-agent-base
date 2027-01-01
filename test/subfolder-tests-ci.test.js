// CI runs `node --test test/*.test.js` and `npm run test:tools`. A glob with one
// star does not enter a subfolder, so a nested `*.test.*` file stays out of CI
// unless its path or folder glob is named in those commands, the workflow, or
// the design contract. PR #123 left the delivery-lab suite behind P7. After
// #193 (`1b879c3`) and #307 (`7c4a467`) edited `test/delivery-lab/*.test.js`,
// CI still ran only `sqlite-failures.test.js` (design check js-process-crash).
// `contracts.test.js` and `harness.test.js` were not run. CI runs this file
// with test/*.test.js, so the next nested test that nobody wires in fails here
// and the message names `npm run test:tools`.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// 1b879c3 (#193) kept the nested delivery-lab tests after JetStream retired.
// 7c4a467 (#307) rewrote contracts.test.js while CI still skipped that folder
// except sqlite-failures.test.js. 48a4e1a is main before this change.
const AFTER_JETSTREAM = "1b879c3e22406991e9e816a1d1c274fe37f36f9a";
const AFTER_A2A_RETIRE = "7c4a4675668472a0570b97ad5ae3570948e5e626";
const MAIN_BEFORE = "48a4e1a370e24f7447b959f76e7acd7872e9f4cc";

function git(args, cwd = repoRoot) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function nestedTestFiles(cwd = repoRoot) {
  return git(["ls-files", "test/*/*.test.*"], cwd)
    .split("\n")
    .filter(Boolean)
    .sort();
}

function workflowText(cwd = repoRoot) {
  const dir = join(cwd, ".github/workflows");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".yml"))
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n")
    .split("\n")
    .filter((line) => !/^\s*(#|(- )?name:|(- )?(run: *)?echo )/.test(line))
    .join("\n");
}

function ciHaystack(cwd = repoRoot) {
  const scripts = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"))
    .scripts;
  return [
    workflowText(cwd),
    readFileSync(join(cwd, "verification/design/contract.json"), "utf8"),
    scripts["test:tools"] ?? "",
  ].join("\n");
}

function folderGlob(file) {
  const slash = file.lastIndexOf("/");
  const dir = file.slice(0, slash);
  const ext = file.slice(file.lastIndexOf(".") + 1);
  return `${dir}/*.test.${ext}`;
}

function uncoveredNestedTests({ files, haystack }) {
  return files.filter(
    (file) => !haystack.includes(file) && !haystack.includes(folderGlob(file)),
  );
}

function uncoveredMessage(files) {
  return [
    `${files.join(", ")}: nested under test/ and not named by CI.`,
    "node --test test/*.test.js does not enter a subfolder.",
    "Add each path, or its folder glob such as test/delivery-lab/*.test.js, to the test:tools script.",
    "CI already runs npm run test:tools. Do not leave the file for a later pass.",
    "PR #193 and #307 edited test/delivery-lab tests after CI stopped running that folder.",
  ].join(" ");
}

function snapshot(commit) {
  const files = git(["ls-tree", "-r", "--name-only", commit, "test"])
    .split("\n")
    .filter((file) => /^test\/[^/]+\/[^/]+\.test\.[^.]+$/.test(file))
    .sort();
  const pkg = JSON.parse(git(["show", `${commit}:package.json`]));
  const workflows = git(["ls-tree", "--name-only", `${commit}:.github/workflows`])
    .split("\n")
    .filter((name) => name.endsWith(".yml"))
    .map((name) => git(["show", `${commit}:.github/workflows/${name}`]))
    .join("\n")
    .split("\n")
    .filter((line) => !/^\s*(#|(- )?name:|(- )?(run: *)?echo )/.test(line))
    .join("\n");
  let contract = "";
  try {
    contract = git(["show", `${commit}:verification/design/contract.json`]);
  } catch {
    contract = "";
  }
  return {
    files,
    haystack: [workflows, contract, pkg.scripts?.["test:tools"] ?? ""].join(
      "\n",
    ),
  };
}

test("every nested test file is named by CI, the design contract, or test:tools", () => {
  const missing = uncoveredNestedTests({
    files: nestedTestFiles(),
    haystack: ciHaystack(),
  });
  assert.deepEqual(missing, [], uncoveredMessage(missing));
});

test("1b879c3 left delivery-lab tests out of CI", () => {
  const missing = uncoveredNestedTests(snapshot(AFTER_JETSTREAM));
  assert.ok(
    missing.includes("test/delivery-lab/contracts.test.js"),
    uncoveredMessage(missing),
  );
  assert.ok(missing.includes("test/delivery-lab/harness.test.js"));
});

test("7c4a467 still left contracts.test.js and harness.test.js out of CI", () => {
  const missing = uncoveredNestedTests(snapshot(AFTER_A2A_RETIRE));
  assert.deepEqual(missing, [
    "test/delivery-lab/contracts.test.js",
    "test/delivery-lab/harness.test.js",
  ]);
});

test("main before this change still skipped those two nested tests", () => {
  const missing = uncoveredNestedTests(snapshot(MAIN_BEFORE));
  assert.deepEqual(missing, [
    "test/delivery-lab/contracts.test.js",
    "test/delivery-lab/harness.test.js",
  ]);
});
