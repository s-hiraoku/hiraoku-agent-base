import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { syncDesignContract } from "../../scripts/design-sync.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const contractPath = "verification/design/contract.json";
const guide = "# Guide\n\nThe cited rule.\n\nOther text.\n";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hab-design-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: root }).status, 0);
  write("docs/guide.md", guide);
  write(
    contractPath,
    JSON.stringify({
      documents: [
        {
          path: "docs/guide.md",
          sha256: sha(guide),
          role: "normative",
          review: "reviewed",
          summary: "Guide.",
        },
      ],
      requirements: [
        {
          id: "R1",
          statement: "Keep the rule.",
          citations: [
            {
              path: "docs/guide.md",
              start: 3,
              end: 3,
              excerpt_sha256: sha("The cited rule.\n"),
            },
          ],
        },
      ],
    }),
  );
  const contract = () =>
    JSON.parse(readFileSync(join(root, contractPath), "utf8"));
  return { root, write, contract };
}

test("the repository contract matches its documents", () => {
  syncDesignContract(join(import.meta.dirname, "../.."), { check: true });
});

test("a change around a cited passage updates the hash, note and line numbers only", (t) => {
  const f = fixture(t);
  const changed = `Intro.\n\n${guide}`;
  f.write("docs/guide.md", changed);
  assert.throws(
    () => syncDesignContract(f.root, { check: true }),
    /docs\/guide\.md: changed/,
  );
  assert.throws(() => syncDesignContract(f.root), /needs --note/);
  const before = f.contract();
  assert.deepEqual(
    syncDesignContract(f.root, {
      note: "Added an intro.",
      today: "2026-12-24",
    }),
    ["docs/guide.md"],
  );
  const after = f.contract();
  assert.equal(after.documents[0].sha256, sha(changed));
  assert.equal(
    after.documents[0].summary,
    "Guide. 2026-12-24: Added an intro.",
  );
  assert.equal(after.requirements[0].citations[0].start, 5);
  assert.equal(after.requirements[0].citations[0].end, 5);
  assert.equal(
    after.requirements[0].statement,
    before.requirements[0].statement,
  );
  syncDesignContract(f.root, { check: true });
});

test("an edited cited passage is refused, names its requirement and writes nothing", (t) => {
  const f = fixture(t);
  f.write("docs/guide.md", guide.replace("cited rule", "new rule"));
  const before = f.contract();
  assert.throws(
    () => syncDesignContract(f.root, { note: "Changed the rule." }),
    /cited by R1 was edited/,
  );
  assert.deepEqual(f.contract(), before);
});

test("a new document needs a summary and becomes a context entry", (t) => {
  const f = fixture(t);
  f.write("docs/new.md", "# New\n");
  assert.throws(
    () => syncDesignContract(f.root, { note: "x" }),
    /docs\/new\.md: new document/,
  );
  syncDesignContract(f.root, { add: { "docs/new.md": "New procedure." } });
  const added = f.contract().documents[1];
  assert.deepEqual(
    [added.path, added.role, added.summary],
    ["docs/new.md", "context", "New procedure."],
  );
  assert.throws(
    () => syncDesignContract(f.root, { add: { "docs/guide.md": "Again." } }),
    /only for a new document/,
  );
});

test("a removed document is refused", (t) => {
  const f = fixture(t);
  rmSync(join(f.root, "docs/guide.md"));
  assert.throws(
    () => syncDesignContract(f.root, { note: "Removed." }),
    /recorded document is missing/,
  );
});
