import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { AuditFile } from "./security.ts";
export const CATEGORIES = [
  "request",
  "auth_denied",
  "authenticated",
  "method",
  "access_denied",
  "rate_limited",
  "resource_rejected",
  "tool_started",
  "tool_succeeded",
  "tool_error",
  "file_read",
  "file_sent",
  "transport_error",
  "anomaly",
  "aggregate",
] as const;
export type Category = (typeof CATEGORIES)[number];
const REASON = /^[a-z][a-z0-9_]{0,47}$/;
const MEDIA_TYPE = /^[a-z]+\/[a-z0-9][a-z0-9._+-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const CONNECTION = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export interface Audit {
  record(
    category: Category,
    correlation: string,
    reason?: string,
    file?: AuditFile,
  ): void | Promise<void>;
  check?(): void;
  note?(category: Category): void;
}
export class LocalAudit implements Audit {
  private count = 0;
  private window = 0;
  private errors = 0;
  private readonly directory: string;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly write: typeof writeSync;
  constructor(
    directory: string,
    maxBytes = 262144,
    now = Date.now,
    write: typeof writeSync = writeSync,
  ) {
    this.directory = directory;
    this.maxBytes = maxBytes;
    this.now = now;
    this.write = write;
    if (maxBytes < 256 || maxBytes > 1048576)
      throw new Error("Invalid audit limit");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077
    )
      throw new Error("Audit unavailable");
    this.record("request", "00000000-0000-4000-8000-000000000000");
  }
  record(
    category: Category,
    correlation: string,
    reason?: string,
    file?: AuditFile,
  ): void {
    if (
      !CATEGORIES.includes(category) ||
      !/^[a-f0-9-]{36}$/.test(correlation) ||
      (category === "file_read" || category === "file_sent") !==
        (file !== undefined) ||
      (file !== undefined &&
        (!Number.isSafeInteger(file.size) ||
          file.size < 0 ||
          !MEDIA_TYPE.test(file.media_type) ||
          !SHA256.test(file.sha256))) ||
      (reason !== undefined &&
        (category === "authenticated"
          ? !CONNECTION.test(reason)
          : (category !== "tool_error" &&
              category !== "auth_denied" &&
              category !== "method") ||
            !REASON.test(reason)))
    )
      throw new Error("Invalid audit event");
    const time = this.now();
    if (time - this.window > 60000) {
      this.window = time;
      this.count = 0;
      this.errors = 0;
    }
    this.count = Math.min(this.count + 1, 65535);
    if (
      [
        "auth_denied",
        "access_denied",
        "resource_rejected",
        "tool_error",
        "rate_limited",
      ].includes(category)
    )
      this.errors = Math.min(this.errors + 1, 65535);
    // Copy the three fields, so nothing else a caller passed reaches the line.
    this.append(
      category,
      correlation,
      time,
      undefined,
      reason,
      file && {
        size: file.size,
        media_type: file.media_type,
        sha256: file.sha256,
      },
    );
    if (this.errors === 20) {
      this.errors++;
      this.append("anomaly", correlation, time);
    }
  }
  aggregate(
    counts: Partial<Record<Category, number>>,
    dropped: number,
    saturated: boolean,
  ) {
    if (
      !counts ||
      Object.keys(counts).length > CATEGORIES.length ||
      Object.entries(counts).some(
        ([key, value]) =>
          !CATEGORIES.includes(key as Category) ||
          !Number.isSafeInteger(value) ||
          value < 0 ||
          value > 65535,
      ) ||
      !Number.isSafeInteger(dropped) ||
      dropped < 1 ||
      dropped > 65535 ||
      typeof saturated !== "boolean"
    )
      throw new Error("Invalid audit event");
    this.append(
      "aggregate",
      "00000000-0000-4000-8000-000000000000",
      this.now(),
      { counts, dropped, saturated, anomaly: dropped >= 20 },
    );
  }
  private append(
    category: Category,
    correlation: string,
    time: number,
    summary?: {
      counts: Partial<Record<Category, number>>;
      dropped: number;
      saturated: boolean;
      anomaly: boolean;
    },
    reason?: string,
    file?: AuditFile,
  ) {
    try {
      const path = join(this.directory, "audit.jsonl");
      for (const name of ["audit.jsonl.1", "audit.jsonl.2"]) {
        if (!existsSync(join(this.directory, name))) continue;
        if (/^audit\.jsonl\.[12]$/.test(name)) {
          const file = join(this.directory, name),
            stat = lstatSync(file);
          if (
            !stat.isFile() ||
            stat.isSymbolicLink() ||
            stat.nlink !== 1 ||
            stat.uid !== process.getuid?.() ||
            stat.mode & 0o077
          )
            throw new Error("Audit unavailable");
          if (time - stat.mtimeMs > 86400000) unlinkSync(file);
        }
      }
      const fd = openSync(
        path,
        constants.O_APPEND |
          constants.O_CREAT |
          constants.O_WRONLY |
          constants.O_NOFOLLOW,
        0o600,
      );
      let rotate = false;
      try {
        const stat = fstatSync(fd);
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.uid !== process.getuid?.() ||
          stat.mode & 0o077
        )
          throw new Error("Audit unavailable");
        const line = `${JSON.stringify({ time: new Date(time).toISOString(), category, correlation, ...(reason ? (category === "authenticated" ? { connection: reason } : category === "method" ? { method: reason } : { reason }) : {}), ...(file ? { file } : {}), ...(summary ? { summary } : {}) })}\n`;
        if (Buffer.byteLength(line) > this.maxBytes)
          throw new Error("Audit unavailable");
        if (stat.size + Buffer.byteLength(line) > this.maxBytes) rotate = true;
        else if (this.write(fd, line) !== Buffer.byteLength(line))
          throw new Error("Audit unavailable");
      } finally {
        closeSync(fd);
      }
      if (rotate) {
        if (existsSync(`${path}.2`)) unlinkSync(`${path}.2`);
        if (existsSync(`${path}.1`)) renameSync(`${path}.1`, `${path}.2`);
        renameSync(path, `${path}.1`);
        this.append(category, correlation, time, summary, reason, file);
      }
    } catch {
      throw new Error("Audit unavailable");
    }
  }
}
export class MemoryAudit implements Audit {
  readonly counts = new Map<Category, number>();
  note(category: Category) {
    this.counts.set(
      category,
      Math.min(65535, (this.counts.get(category) ?? 0) + 1),
    );
  }
  record(category: Category, correlation: string) {
    void correlation;
    this.counts.set(
      category,
      Math.min(65535, (this.counts.get(category) ?? 0) + 1),
    );
  }
}
