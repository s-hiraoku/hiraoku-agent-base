/**
 * Keeps the document records in verification/design/contract.json in step with the documents.
 *
 *   npm run design:sync -- --check
 *   npm run design:sync -- --note "<what changed>" [--add <path>="<summary>"]...
 *
 * It touches only facts about documents: their hash, a dated note in their summary, the line
 * numbers of citations whose text did not change, and entries for new context documents.
 * Requirements, checks and conflicts are a person's decision: when a cited passage was
 * edited, it stops and names the requirement instead of accepting the new text.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const CONTRACT = "verification/design/contract.json";
// The same document set as the pinned hirastack audit (hirastack/cli.py `document_paths`).
const TEXT = new Set([".md", ".mdx", ".rst", ".adoc", ".txt"]);
const IMAGES = new Set([
  ".png",
  ".svg",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".pdf",
]);

interface DocumentEntry {
  path: string;
  sha256: string;
  role: string;
  review: string;
  summary: string;
  read_scope?: string;
}
interface Citation {
  path: string;
  start: number;
  end: number;
  excerpt_sha256: string;
}
interface Requirement {
  id: string;
  citations: Citation[];
}
interface Contract {
  documents: DocumentEntry[];
  requirements: Requirement[];
}

const sha256 = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

function documentPaths(root: string): string[] {
  const git = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (git.status !== 0) throw new Error("git ls-files failed");
  return [...new Set(git.stdout.split("\0"))]
    .filter((path) => {
      const suffix = extname(path).toLowerCase();
      return (
        path !== "" &&
        (TEXT.has(suffix) || (path.startsWith("docs/") && !IMAGES.has(suffix)))
      );
    })
    .filter((path) => existsSync(join(root, path)))
    .sort();
}

/** Every start line (1-based) where `length` lines hash to `hash`. */
function findExcerpt(lines: string[], length: number, hash: string): number[] {
  const found: number[] = [];
  for (let at = 0; at + length <= lines.length; at++)
    if (sha256(lines.slice(at, at + length).join("")) === hash)
      found.push(at + 1);
  return found;
}

export interface SyncOptions {
  check?: boolean;
  note?: string;
  add?: Record<string, string>;
  today?: string;
}

/** Returns what was updated, or throws with every reason the contract cannot be synced. */
export function syncDesignContract(
  root: string,
  { check = false, note, add = {}, today }: SyncOptions = {},
): string[] {
  const file = join(root, CONTRACT);
  const contract = JSON.parse(readFileSync(file, "utf8")) as Contract;
  const paths = documentPaths(root);
  const recorded = new Map(contract.documents.map((doc) => [doc.path, doc]));
  const problems: string[] = [];
  const updated: string[] = [];
  const stamp = today ?? new Date().toISOString().slice(0, 10);

  for (const doc of contract.documents)
    if (!paths.includes(doc.path))
      problems.push(`${doc.path}: recorded document is missing`);

  for (const path of paths) {
    const hash = sha256(readFileSync(join(root, path)));
    const doc = recorded.get(path);
    if (!doc) {
      const summary = add[path]?.trim();
      if (check || !summary) {
        problems.push(`${path}: new document, needs --add ${path}="<summary>"`);
        continue;
      }
      contract.documents.push({
        path,
        sha256: hash,
        role: "context",
        review: "reviewed",
        summary,
        read_scope: "full",
      });
      updated.push(path);
    } else if (doc.sha256 !== hash) {
      if (check || !note?.trim()) {
        problems.push(`${path}: changed, needs --note "<what changed>"`);
        continue;
      }
      doc.sha256 = hash;
      doc.summary = `${doc.summary} ${stamp}: ${note.trim()}`;
      updated.push(path);
    }
  }
  for (const path of Object.keys(add))
    if (recorded.has(path) || !paths.includes(path))
      problems.push(`${path}: --add is only for a new document`);

  const lines = new Map<string, string[]>();
  // Conflict citations are a record of the time they were resolved; the audit skips them too.
  for (const item of contract.requirements)
    for (const cite of item.citations) {
      if (!paths.includes(cite.path)) continue;
      if (!lines.has(cite.path))
        lines.set(
          cite.path,
          readFileSync(join(root, cite.path), "utf8").split(/(?<=\n)/),
        );
      const text = lines.get(cite.path)!;
      const length = cite.end - cite.start + 1;
      if (
        sha256(text.slice(cite.start - 1, cite.end).join("")) ===
        cite.excerpt_sha256
      )
        continue;
      const at = findExcerpt(text, length, cite.excerpt_sha256);
      if (at.length === 1 && !check) {
        cite.start = at[0]!;
        cite.end = at[0]! + length - 1;
      } else
        problems.push(
          `${cite.path}:${cite.start}-${cite.end}: text cited by ${item.id} ` +
            (at.length === 1 ? "moved" : "was edited; a person must review it"),
        );
    }

  if (problems.length > 0) throw new Error(problems.join("\n"));
  if (!check)
    writeFileSync(file, `${JSON.stringify(contract, null, 2)}\n`, "utf8");
  return updated;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    const { values } = parseArgs({
      options: {
        check: { type: "boolean" },
        note: { type: "string" },
        add: { type: "string", multiple: true },
      },
    });
    const add = Object.fromEntries(
      (values.add ?? []).map((entry) => {
        const at = entry.indexOf("=");
        if (at < 1) throw new Error(`--add needs <path>=<summary>: ${entry}`);
        return [entry.slice(0, at), entry.slice(at + 1)];
      }),
    );
    const updated = syncDesignContract(
      fileURLToPath(new URL("..", import.meta.url)),
      { check: values.check, note: values.note, add },
    );
    process.stdout.write(
      values.check
        ? "design contract matches the documents\n"
        : `updated: ${updated.join(", ") || "none"}\n`,
    );
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
