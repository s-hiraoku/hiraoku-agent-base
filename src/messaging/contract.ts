/** Transport-neutral HAB message wire contract. No IO, identity lookup or task execution. */
import { createHash } from "node:crypto";
export const CONTRACT_VERSION = 1 as const;
/** Default deadline that agent SDK clients give the messages they build. */
export const DELIVERY_TTL_MS = 3_600_000;
/** Longest deadline a message may carry; hab_send and hab_reply use it (ADR-019). */
export const MAX_DELIVERY_TTL_MS = 7 * 86_400_000;
/** How long the host keeps a read message's body so its recipient can read it again. */
export const READ_BODY_RETENTION_MS = 7 * 86_400_000;
export const RECORD_RETENTION_MS = 30 * 86_400_000;
/** Upper bound shared with client ACK retry policy, not an automatic scheduler. */
export const MAX_ACK_RETRY_MS = 30 * 86_400_000;
/** Host supplies 128 bits of fresh random entropy; the contract module performs no IO. */
export function makeReplayBoundMessageId(
  firstSentAt: string,
  entropyHex: string,
): string {
  const at = timestamp(firstSentAt);
  if (
    at < 0 ||
    typeof entropyHex !== "string" ||
    !/^[a-f0-9]{32}$/.test(entropyHex)
  )
    return fail();
  return `rm1.${at}.${entropyHex}`;
}
export function isReplayBoundMessageId(
  value: unknown,
  expiresAt: unknown,
): boolean {
  if (
    typeof value !== "string" ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt)
  )
    return false;
  const sent = replayBoundSentAt(value);
  return (
    sent !== undefined &&
    sent < expiresAt &&
    expiresAt - sent <= MAX_DELIVERY_TTL_MS
  );
}
/** The first_sent_at milliseconds a replay-bound ID carries, or undefined for another ID. */
export function replayBoundSentAt(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^rm1\.(0|[1-9][0-9]{0,15})\.([a-f0-9]{32})$/.exec(value);
  return match && Number.isSafeInteger(Number(match[1]))
    ? Number(match[1])
    : undefined;
}
export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };
/** A small file carried inside the message (ADR-041). */
export interface FilePart {
  type: "file";
  name: string;
  media_type: string;
  size: number;
  sha256: string;
  content: { text: string } | { base64: string };
}
export type Part =
  | { type: "text"; text: string }
  | { type: "data"; schema_id: string; schema_version: number; value: Json }
  | FilePart;
export interface Submission {
  version: 1;
  message_id: string;
  recipient_id: string;
  kind: string;
  body: { parts: Part[] };
  thread_id: string;
  in_reply_to: null | { sender_id: string; message_id: string };
  first_sent_at: string;
  expires_at: string;
}
/** Required deployment policy: these values are not implicit product defaults. */
export interface ContractLimits {
  envelope_bytes: number;
  text_bytes: number;
  data_bytes: number;
  parts: number;
  json_depth: number;
  json_nodes: number;
  /** File parts are refused unless this is set. */
  files?: FileLimits;
}
export interface FileLimits {
  /** Largest text file (text/*, JSON, CSV), in bytes. */
  text_file_bytes: number;
  /** Largest image or PDF, in bytes. */
  binary_file_bytes: number;
  /** File parts per message. */
  count: number;
  /** All files of one message together, in bytes. */
  total_bytes: number;
}
/** The product limits of ADR-041, applied by a host whose config has a `files` section. */
export const HOST_FILE_LIMITS: Readonly<FileLimits> = Object.freeze({
  text_file_bytes: 256 * 1024,
  binary_file_bytes: 1024 * 1024,
  count: 4,
  total_bytes: 2 * 1024 * 1024,
});
type ErrorCode =
  | "invalid_contract"
  | "unsupported_version"
  | "capacity_exceeded"
  | "invalid_limits"
  | "invalid_file_name"
  | "unsupported_file_type"
  | "invalid_file_content"
  | "file_type_mismatch"
  | "file_size_mismatch"
  | "file_sha256_mismatch";
export class ContractError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.name = "ContractError";
    this.code = code;
  }
}
const fail = (code: ErrorCode = "invalid_contract"): never => {
  throw new ContractError(code);
};
// Counts without encoding, so oversized input is refused before allocating for it.
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return fail();
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return fail();
  for (const key of Reflect.ownKeys(v)) {
    if (typeof key !== "string") return fail();
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (!d || !("value" in d) || !d.enumerable) return fail();
  }
  return v as Record<string, unknown>;
}
function fields(
  v: Record<string, unknown>,
  required: string[],
  optional: string[] = [],
) {
  if (
    required.some((k) => !Object.hasOwn(v, k)) ||
    Object.keys(v).some((k) => !required.includes(k) && !optional.includes(k))
  )
    fail();
}
function id(v: unknown): string {
  if (typeof v !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v))
    return fail();
  return v;
}
function integer(v: unknown, min: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min)
    return fail();
  return v;
}
function cap(n: number, max: number) {
  if (n > max) throw new ContractError("capacity_exceeded");
}
function timestamp(v: unknown): number {
  if (
    typeof v !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)
  )
    return fail();
  const n = Date.parse(v);
  if (!Number.isFinite(n) || new Date(n).toISOString() !== v) return fail();
  return n;
}
const limitKeys = [
  "envelope_bytes",
  "text_bytes",
  "data_bytes",
  "parts",
  "json_depth",
  "json_nodes",
] as const;
const fileLimitKeys = [
  "text_file_bytes",
  "binary_file_bytes",
  "count",
  "total_bytes",
] as const;
function positiveLimits(
  v: Record<string, unknown> | undefined,
  keys: readonly string[],
): boolean {
  return (
    !!v &&
    Object.keys(v).length === keys.length &&
    keys.every(
      (k) =>
        typeof v[k] === "number" &&
        Number.isSafeInteger(v[k]) &&
        (v[k] as number) >= 1,
    )
  );
}
export function validateLimits(limits: ContractLimits): void {
  const v = record(limits);
  const { files, ...base } = v;
  if (
    !positiveLimits(base, limitKeys) ||
    (Object.hasOwn(v, "files") &&
      !positiveLimits(files ? record(files) : undefined, fileLimitKeys))
  )
    throw new ContractError("invalid_limits");
}
const textType = /^(?:text\/[a-z0-9][a-z0-9._+-]{0,63}|application\/json)$/;
const startsWith = (data: Buffer, magic: string, offset = 0) =>
  data.subarray(offset, offset + magic.length).toString("latin1") === magic;
/** Leading bytes each accepted non-text media type must have. */
const binaryTypes = new Map<string, (data: Buffer) => boolean>([
  ["image/png", (d) => startsWith(d, "\x89PNG\r\n\x1a\n")],
  ["image/jpeg", (d) => startsWith(d, "\xff\xd8\xff")],
  ["image/webp", (d) => startsWith(d, "RIFF") && startsWith(d, "WEBP", 8)],
  ["image/gif", (d) => startsWith(d, "GIF87a") || startsWith(d, "GIF89a")],
  ["application/pdf", (d) => startsWith(d, "%PDF-")],
]);
/** The size cap of one file of this media type; undefined for a type HAB does not take. */
export function maxFileBytes(
  mediaType: string,
  limits: FileLimits,
): number | undefined {
  if (textType.test(mediaType)) return limits.text_file_bytes;
  return binaryTypes.has(mediaType) ? limits.binary_file_bytes : undefined;
}
/** Names are display data, never paths. */
function fileName(v: unknown): string {
  if (
    typeof v !== "string" ||
    v === "" ||
    v === "." ||
    v.includes("..") ||
    /[/\\\p{Cc}\p{Surrogate}]/u.test(v) ||
    bytes(v) > 255
  )
    return fail("invalid_file_name");
  return v;
}
/** Decodes content, refusing oversized input before allocating for it. */
function fileData(
  v: unknown,
  max: number,
): { content: FilePart["content"]; data: Buffer } {
  const c = record(v);
  fields(c, [], ["text", "base64"]);
  if (Object.keys(c).length !== 1) return fail();
  if (Object.hasOwn(c, "text")) {
    const text = c.text;
    if (typeof text !== "string") return fail();
    cap(bytes(text), max);
    // A lone surrogate has no UTF-8 form; encoding would silently replace it.
    if (/\p{Surrogate}/u.test(text)) return fail("invalid_file_content");
    return { content: { text }, data: Buffer.from(text, "utf8") };
  }
  const base64 = c.base64;
  if (typeof base64 !== "string") return fail();
  cap(base64.length, Math.ceil(max / 3) * 4);
  const data = Buffer.from(base64, "base64");
  // Only the canonical form round-trips: standard alphabet, padded, no spaces.
  if (data.toString("base64") !== base64) return fail("invalid_file_content");
  cap(data.byteLength, max);
  return { content: { base64 }, data };
}
function isUtf8Text(data: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return false;
  }
  return !data.includes(0);
}
function filePart(p: Record<string, unknown>, limits: FileLimits): FilePart {
  fields(p, ["type", "name", "media_type", "size", "sha256", "content"]);
  const name = fileName(p.name);
  const mediaType = p.media_type;
  if (typeof mediaType !== "string") return fail();
  const isText = textType.test(mediaType);
  const matches = binaryTypes.get(mediaType);
  if (!isText && !matches) return fail("unsupported_file_type");
  const size = integer(p.size, 0);
  if (typeof p.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.sha256))
    return fail();
  const { content, data } = fileData(
    p.content,
    isText ? limits.text_file_bytes : limits.binary_file_bytes,
  );
  if (matches) {
    if (!matches(data)) return fail("file_type_mismatch");
  } else if (!isUtf8Text(data)) return fail("invalid_file_content");
  if (size !== data.byteLength) return fail("file_size_mismatch");
  if (p.sha256 !== createHash("sha256").update(data).digest("hex"))
    return fail("file_sha256_mismatch");
  return {
    type: "file",
    name,
    media_type: mediaType,
    size,
    sha256: p.sha256,
    content,
  };
}
/** A file part is described by its metadata alone; other parts are unchanged. */
function withoutContent(part: Part) {
  if (part.type !== "file") return part;
  return {
    type: part.type,
    name: part.name,
    media_type: part.media_type,
    size: part.size,
    sha256: part.sha256,
  };
}
/** Validate bounded JSON without invoking getters, toJSON or arbitrary serialization. */
function json(
  v: unknown,
  limits: ContractLimits,
  depth = 0,
  budget = { nodes: 0 },
  ancestors = new Set<object>(),
): Json {
  cap(++budget.nodes, limits.json_nodes);
  cap(depth, limits.json_depth);
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return fail();
    return v;
  }
  if (typeof v !== "object" || ancestors.has(v)) return fail();
  ancestors.add(v);
  try {
    if (Array.isArray(v)) {
      // Reject holes, accessors and additional array properties.
      if (
        Object.keys(v).length !== v.length ||
        Reflect.ownKeys(v).length !== v.length + 1
      )
        return fail();
      const result: Json[] = [];
      for (let i = 0; i < v.length; i++) {
        const d = Object.getOwnPropertyDescriptor(v, String(i));
        if (!d || !("value" in d) || !d.enumerable) return fail();
        result.push(json(d.value, limits, depth + 1, budget, ancestors));
      }
      return result;
    }
    const obj = record(v);
    // Null prototype preserves keys such as __proto__ without prototype mutation.
    const out: Record<string, Json> = Object.create(null);
    for (const [k, value] of Object.entries(obj))
      out[k] = json(value, limits, depth + 1, budget, ancestors);
    return out;
  } finally {
    ancestors.delete(v);
  }
}
/** Parses a caller submission only. Caller-supplied sender_id is always rejected.
 * Authentication, authorization and DB-time checks
 * belong to the service boundary and are mandatory before acceptance.
 */
export function parseSubmission(
  input: unknown,
  limits: ContractLimits,
): Submission {
  validateLimits(limits);
  const v = record(json(input, limits));
  if (v.version !== CONTRACT_VERSION)
    throw new ContractError("unsupported_version");
  fields(v, [
    "version",
    "message_id",
    "recipient_id",
    "kind",
    "body",
    "thread_id",
    "in_reply_to",
    "first_sent_at",
    "expires_at",
  ]);
  const sent = timestamp(v.first_sent_at);
  const expiry = timestamp(v.expires_at);
  if (expiry <= sent || expiry - sent > MAX_DELIVERY_TTL_MS) fail();
  if (
    typeof v.message_id === "string" &&
    v.message_id.startsWith("rm1.") &&
    (replayBoundSentAt(v.message_id) !== sent ||
      !isReplayBoundMessageId(v.message_id, expiry))
  )
    fail();
  const body = record(v.body);
  fields(body, ["parts"]);
  if (!Array.isArray(body.parts) || !body.parts.length) return fail();
  cap(body.parts.length, limits.parts);
  let textBytes = 0,
    dataBytes = 0,
    files = 0,
    fileBytes = 0;
  const parts = body.parts.map((raw): Part => {
    const p = record(raw);
    if (p.type === "text") {
      fields(p, ["type", "text"]);
      if (typeof p.text !== "string") return fail();
      textBytes += bytes(p.text);
      cap(textBytes, limits.text_bytes);
      return { type: "text", text: p.text };
    }
    if (p.type === "data") {
      fields(p, ["type", "schema_id", "schema_version", "value"]);
      const value = p.value as Json;
      dataBytes += bytes(JSON.stringify(value));
      cap(dataBytes, limits.data_bytes);
      return {
        type: "data",
        schema_id: id(p.schema_id),
        schema_version: integer(p.schema_version, 1),
        value,
      };
    }
    if (p.type === "file" && limits.files) {
      cap(++files, limits.files.count);
      const file = filePart(p, limits.files);
      fileBytes += file.size;
      cap(fileBytes, limits.files.total_bytes);
      return file;
    }
    return fail();
  });
  let reply: Submission["in_reply_to"] = null;
  if (v.in_reply_to !== null) {
    const r = record(v.in_reply_to);
    fields(r, ["sender_id", "message_id"]);
    reply = { sender_id: id(r.sender_id), message_id: id(r.message_id) };
  }
  const result: Submission = {
    version: 1,
    message_id: id(v.message_id),
    recipient_id: id(v.recipient_id),
    kind: id(v.kind),
    body: { parts },
    thread_id: id(v.thread_id),
    in_reply_to: reply,
    first_sent_at: v.first_sent_at as string,
    expires_at: v.expires_at as string,
  };
  // File content is bounded by the file limits, not by the envelope.
  const envelope = { ...result, body: { parts: parts.map(withoutContent) } };
  cap(bytes(JSON.stringify(envelope)), limits.envelope_bytes);
  return result;
}
/** Stable comparison material; caller must add the verified sender before hashing.
 * Preserves part order and all JSON string contents; sorts only object keys.
 * A file is compared by name, media type, size and SHA-256, not by its content.
 * This is not a public/loggable fingerprint and performs no authentication.
 */
export function comparisonMaterial(
  senderId: string,
  input: unknown,
  limits: ContractLimits,
): string {
  const submission = parseSubmission(input, limits);
  const sort = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(sort);
    if (value !== null && typeof value === "object") {
      const out: Record<string, Json> = Object.create(null);
      for (const k of Object.keys(value).sort()) out[k] = sort(value[k]);
      return out;
    }
    return value;
  };
  return JSON.stringify(
    sort({
      sender_id: id(senderId),
      ...submission,
      body: { parts: submission.body.parts.map(withoutContent) },
    } as unknown as Json),
  );
}

export interface AckRequest {
  sender_id: string;
  message_id: string;
  generation: number;
  lease_token: string;
  request_id: string;
}
export function parseAck(input: unknown, limits: ContractLimits): AckRequest {
  validateLimits(limits);
  const v = record(json(input, limits));
  fields(v, [
    "sender_id",
    "message_id",
    "generation",
    "lease_token",
    "request_id",
  ]);
  if (
    typeof v.lease_token !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(v.lease_token)
  )
    return fail();
  const result = {
    sender_id: id(v.sender_id),
    message_id: id(v.message_id),
    generation: integer(v.generation, 1),
    lease_token: v.lease_token,
    request_id: id(v.request_id),
  };
  cap(bytes(JSON.stringify(result)), limits.envelope_bytes);
  return result;
}
