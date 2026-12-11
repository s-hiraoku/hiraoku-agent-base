// An unattended `claude -p` is not read-only just because the command passes
// `--allowedTools` or `--disallowedTools`. `--allowedTools` merges with the job
// user's ~/.claude/settings.json and .claude/settings.local.json, and a Bash
// denylist matches the command as written (`git -C . push` slips past
// `Bash(git push *)`). PR #323 shipped the denylist. The first commit of #328
// replaced it with an allowlist and called that the boundary. The follow-up
// dropped inherited allow rules with `--setting-sources project` and
// `--permission-mode dontAsk`. CI runs this file with test/*.test.js, so the
// next copy of either shortcut fails here and the message names those flags.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const RUNBOOK = "docs/operations/samwise.md";
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// 639ddd1 called `--allowedTools` the boundary. 1be865e used `--disallowedTools`.
// 12d1e78 is the follow-up that drops inherited user and local allow rules.
const ALLOWLIST_ONLY = "639ddd1f9127d4a17a70774d500aee4bf7d5b537";
const DENYLIST_ONLY = "1be865e2bd54b9923babde3e135a4518e5e9efde";
const INHERITED_RULES_DROPPED = "12d1e789fa4be2eb772f1bf7eb8ee0de88b7bb0a";

function boundaryMessage(file, line) {
  return [
    `${file}:${line}: unattended claude -p still inherits the job user's allow rules.`,
    "--allowedTools only adds rules and merges with ~/.claude/settings.json and .claude/settings.local.json;",
    "a --disallowedTools Bash list is not a boundary.",
    "Pass --setting-sources project --permission-mode dontAsk so user and local settings are not loaded",
    "and any tool use no rule allows is refused.",
  ].join(" ");
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

function unescapeXml(value) {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");
}

function shellWords(input) {
  const words = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i += 1;
    if (i >= input.length) break;
    if (input.startsWith("&&", i) || input.startsWith("||", i)) {
      i += 2;
      continue;
    }
    if (input[i] === ";" || input[i] === "|" || input[i] === "&") {
      i += 1;
      continue;
    }
    if (input[i] === ">") break;
    let word = "";
    let quote = "";
    while (i < input.length) {
      const c = input[i];
      if (quote) {
        if (c === quote) {
          quote = "";
          i += 1;
          continue;
        }
        word += c;
        i += 1;
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        i += 1;
        continue;
      }
      if (/\s/.test(c) || c === ";" || c === "|" || c === "&" || c === ">") {
        break;
      }
      word += c;
      i += 1;
    }
    if (word) words.push(word);
  }
  return words;
}

function flagsAfterClaude(words) {
  const start = words.findIndex(
    (word) => word === "claude" || word.endsWith("/claude"),
  );
  if (start === -1) return null;
  const flags = new Map();
  for (let i = start + 1; i < words.length; i += 1) {
    const word = words[i];
    if (!word.startsWith("--")) continue;
    const eq = word.indexOf("=");
    if (eq !== -1) {
      flags.set(word.slice(2, eq), word.slice(eq + 1));
      continue;
    }
    const next = words[i + 1];
    if (next && !next.startsWith("-")) {
      flags.set(word.slice(2), next);
      i += 1;
    } else {
      flags.set(word.slice(2), "");
    }
  }
  return flags;
}

function claudeFlagsFromArgs(args) {
  const shell = /(^|\/)(sh|bash)$/.test(args[0] ?? "");
  const scriptAt = args.indexOf("-c");
  if (shell && scriptAt !== -1 && args[scriptAt + 1]) {
    return flagsAfterClaude(shellWords(args[scriptAt + 1]));
  }
  return flagsAfterClaude(args);
}

function programArguments(xml) {
  const array = xml.match(
    /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/,
  );
  if (!array) return null;
  const args = [];
  const re = /<string>([\s\S]*?)<\/string>/g;
  let match;
  while ((match = re.exec(array[1]))) args.push(unescapeXml(match[1]));
  return args;
}

function settingSourcesAreProjectOnly(value) {
  const parts = value.split(",").map((part) => part.trim()).filter(Boolean);
  return parts.length === 1 && parts[0] === "project";
}

function boundaryGaps(flags) {
  const gaps = [];
  if (!settingSourcesAreProjectOnly(flags.get("setting-sources") ?? "")) {
    gaps.push("--setting-sources project");
  }
  if (flags.get("permission-mode") !== "dontAsk") {
    gaps.push("--permission-mode dontAsk");
  }
  return gaps;
}

function firstFlagValue(text, name) {
  const re = new RegExp(`--${name}(?:=|\\s+)([^\\s\`"']+)`);
  const match = text.match(re);
  return match ? match[1].replace(/[.,;:]+$/, "") : "";
}

function unattendedParagraph(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /\bunattended\b/.test(line));
  if (start === -1) return null;
  const chunk = [];
  for (let i = start; i < lines.length; i += 1) {
    if (i > start && lines[i].trim() === "") break;
    chunk.push(lines[i]);
  }
  return { line: start + 1, text: chunk.join("\n") };
}

function unattendedClaudeBoundary(text, file = RUNBOOK) {
  const problems = [];
  const paragraph = unattendedParagraph(text);
  if (!paragraph) {
    problems.push(boundaryMessage(file, 1));
  } else if (
    !settingSourcesAreProjectOnly(firstFlagValue(paragraph.text, "setting-sources")) ||
    firstFlagValue(paragraph.text, "permission-mode") !== "dontAsk"
  ) {
    problems.push(boundaryMessage(file, paragraph.line));
  }

  const fenceRe = /```xml\n([\s\S]*?)```/g;
  let fence;
  let foundClaude = false;
  while ((fence = fenceRe.exec(text))) {
    const args = programArguments(fence[1]);
    if (!args) continue;
    const flags = claudeFlagsFromArgs(args);
    if (!flags) continue;
    foundClaude = true;
    if (boundaryGaps(flags).length === 0) continue;
    const claudeAt = fence[1].search(/claude/);
    const line = lineOf(text, fence.index + "```xml\n".length + Math.max(claudeAt, 0));
    problems.push(boundaryMessage(file, line));
  }
  if (!foundClaude) problems.push(boundaryMessage(file, 1));
  return problems;
}

function showRunbook(rev) {
  return execFileSync("git", ["show", `${rev}:${RUNBOOK}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

test("the samwise runbook drops inherited allow rules for unattended claude -p", () => {
  const problems = unattendedClaudeBoundary(
    readFileSync(join(repoRoot, RUNBOOK), "utf8"),
    RUNBOOK,
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("the fix that dropped inherited allow rules passes", () => {
  const problems = unattendedClaudeBoundary(
    showRunbook(INHERITED_RULES_DROPPED),
    RUNBOOK,
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("639ddd1's allowlist-only template fails and names the flags to pass", () => {
  const problems = unattendedClaudeBoundary(showRunbook(ALLOWLIST_ONLY), RUNBOOK);
  assert.deepEqual(
    problems.map((problem) => problem.slice(0, problem.indexOf(": "))),
    [`${RUNBOOK}:58`, `${RUNBOOK}:94`],
  );
  for (const problem of problems) {
    assert.match(problem, /--setting-sources project/);
    assert.match(problem, /--permission-mode dontAsk/);
    assert.match(problem, /--allowedTools only adds rules/);
  }
});

test("1be865e's denylist template fails and names the same flags", () => {
  const problems = unattendedClaudeBoundary(showRunbook(DENYLIST_ONLY), RUNBOOK);
  assert.deepEqual(
    problems.map((problem) => problem.slice(0, problem.indexOf(": "))),
    [`${RUNBOOK}:42`, `${RUNBOOK}:65`],
  );
  for (const problem of problems) {
    assert.match(problem, /Pass --setting-sources project --permission-mode dontAsk/);
  }
});

test("setting-sources that still loads user rules is not a boundary", () => {
  const text = [
    "For an unattended run, pass --setting-sources project and --permission-mode dontAsk.",
    "",
    "```xml",
    '<plist><dict><key>ProgramArguments</key><array>',
    "<string>/bin/sh</string>",
    "<string>-c</string>",
    "<string>exec /ABSOLUTE/BIN/claude -p hi --setting-sources user,project --permission-mode dontAsk</string>",
    "</array></dict></plist>",
    "```",
    "",
  ].join("\n");
  const problems = unattendedClaudeBoundary(text, RUNBOOK);
  assert.equal(problems.length, 1);
  assert.match(problems[0], new RegExp(`^${RUNBOOK}:7:`));
  assert.match(problems[0], /--setting-sources project/);
  assert.match(problems[0], /--permission-mode dontAsk/);
});
