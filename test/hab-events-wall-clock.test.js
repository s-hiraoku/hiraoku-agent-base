// start() runs the dispatcher on setInterval, and settle() treats a gap longer
// than outage_after_ms as an outage. A test that starts the dispatcher and then
// waits on the wall clock flakes on a busy CI runner: PR #349 replaced a 3.2 s
// sleep with a 15 s Date.now() poll, and the same test still failed in #374
// because an event-loop stall looked like an outage. PR #378 injects now, holds
// each POST until the test releases it, and advances time with mock timers.
// CI runs this file with test/*.test.js, so the next copy of either wait fails
// here and the message names that fix.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const EVENTS_TEST = "test/hab-events.test.js";
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// edb20a8 is main before #349: the slow-delivery test slept 3.2 s.
// 926060e is main after #349 and before #378: it polled Date.now() for 15 s
// and still used the real clock against outage_after_ms: 800.
// 693eb7f is the #378 merge that injects now and mock timers.
const FIXED_SLEEP = "edb20a8a54568220de73abcff1165eb2df2cd174";
const DATE_NOW_POLL = "926060e7e219e4b109fa129015ce0929b3aabe78";
const CLOCK_INJECTED = "693eb7ffd7557d661a53699b5dbcbc931b246de8";

function wallClockMessage(file, line, title) {
  return [
    `${file}:${line}: "${title}" starts the dispatcher and waits on the wall clock.`,
    "start() uses setInterval, and settle() treats a gap longer than outage_after_ms as an outage,",
    "so a busy CI runner can fail a correct run.",
    "Inject now, hold each POST until the test releases it, and advance time with t.mock.timers.",
    "Do not wait with setTimeout, delayMs, or a Date.now() deadline.",
    "PR #349 replaced a 3.2 s sleep with a 15 s Date.now() poll and the test still flaked; PR #378 is the fix.",
  ].join(" ");
}

function testTitle(block) {
  const match = block.match(/^test\(\s*(["'`])([\s\S]*?)\1/);
  return match ? match[2] : "(untitled test)";
}

function testBlocks(source) {
  const lines = source.split("\n");
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^test\(/.test(lines[i])) starts.push(i);
  }
  return starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] : lines.length;
    return {
      line: start + 1,
      text: lines.slice(start, end).join("\n"),
    };
  });
}

function startsDispatcher(block) {
  return /\.events\.start\s*\(/.test(block) || /\bevents\.start\s*\(/.test(block);
}

function injectsNow(block) {
  return /\bnow\s*:/.test(block);
}

function waitsOnWallClock(block) {
  return (
    /\bdelayMs\s*:/.test(block) ||
    /\bsetTimeout\s*\(/.test(block) ||
    /\bDate\.now\s*\(\s*\)\s*\+/.test(block) ||
    /\bDate\.now\s*\(\s*\)\s*</.test(block) ||
    /\bAtomics\.wait\s*\(/.test(block)
  );
}

function drivesMockTimers(block) {
  return /\bmock\.timers\b/.test(block);
}

function wallClockStartProblems(source, file = EVENTS_TEST) {
  const problems = [];
  for (const block of testBlocks(source)) {
    if (!startsDispatcher(block.text)) continue;
    if (
      injectsNow(block.text) &&
      drivesMockTimers(block.text) &&
      !waitsOnWallClock(block.text)
    ) {
      continue;
    }
    problems.push(wallClockMessage(file, block.line, testTitle(block.text)));
  }
  return problems;
}

function showEventsTest(rev) {
  return execFileSync("git", ["show", `${rev}:${EVENTS_TEST}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

function workingTreeProblems() {
  const problems = [];
  const testRoot = join(repoRoot, "test");
  for (const name of readdirSync(testRoot)) {
    if (!name.endsWith(".test.js")) continue;
    // This file holds a refused fixture that calls start() and sleeps.
    if (name === "hab-events-wall-clock.test.js") continue;
    const file = `test/${name}`;
    problems.push(
      ...wallClockStartProblems(readFileSync(join(testRoot, name), "utf8"), file),
    );
  }
  return problems;
}

test("dispatcher tests that call start() do not wait on the wall clock", () => {
  const problems = workingTreeProblems();
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("the #378 fix that injects now and mock timers passes", () => {
  const problems = wallClockStartProblems(showEventsTest(CLOCK_INJECTED));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("the pre-#349 3.2 s sleep fails and names the injected-clock fix", () => {
  const problems = wallClockStartProblems(showEventsTest(FIXED_SLEEP));
  assert.equal(problems.length, 1);
  assert.match(problems[0], new RegExp(`^${EVENTS_TEST}:\\d+:`));
  assert.match(problems[0], /a slow delivery pass is not mistaken for an outage/);
  assert.match(problems[0], /Inject now, hold each POST/);
  assert.match(problems[0], /t\.mock\.timers/);
  assert.match(problems[0], /PR #378 is the fix/);
});

test("the #349 Date.now() poll still fails and names the same fix", () => {
  const problems = wallClockStartProblems(showEventsTest(DATE_NOW_POLL));
  assert.equal(problems.length, 1);
  assert.match(problems[0], new RegExp(`^${EVENTS_TEST}:\\d+:`));
  assert.match(problems[0], /Do not wait with setTimeout, delayMs, or a Date.now\(\) deadline/);
  assert.match(problems[0], /PR #349 replaced a 3.2 s sleep/);
});

test("a start() test that injects now but still sleeps is refused", () => {
  const source = [
    'test("sleeps after start", async (t) => {',
    "  let now = Date.now();",
    "  const f = await setup(t, { events: { now: () => now } });",
    "  t.mock.timers.enable({ apis: [\"setInterval\"] });",
    "  f.events.start();",
    "  await new Promise((r) => setTimeout(r, 3200));",
    "});",
    "",
  ].join("\n");
  const problems = wallClockStartProblems(source, EVENTS_TEST);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /sleeps after start/);
});
