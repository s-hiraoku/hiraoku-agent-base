import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  parseSubmission,
  comparisonMaterial,
} from "../src/messaging/index.ts";

// Small test policy, so that every cap is reached with a few bytes.
const limits = {
  envelope_bytes: 32768,
  text_bytes: 1000,
  data_bytes: 1000,
  parts: 8,
  json_depth: 20,
  json_nodes: 1000,
};
const fileLimits = {
  ...limits,
  files: {
    text_file_bytes: 64,
    binary_file_bytes: 96,
    count: 4,
    total_bytes: 200,
  },
};
const message = (parts) => ({
  version: 1,
  message_id: "m-1",
  recipient_id: "recipient-opaque",
  kind: "question",
  body: { parts },
  thread_id: "thread-1",
  in_reply_to: null,
  first_sent_at: "2030-01-01T00:00:00.000Z",
  expires_at: "2030-01-01T01:00:00.000Z",
});
const latin1 = (s) => Buffer.from(s, "latin1");
function file(name, mediaType, data, content) {
  return {
    type: "file",
    name,
    media_type: mediaType,
    size: data.byteLength,
    sha256: createHash("sha256").update(data).digest("hex"),
    content: content ?? { base64: data.toString("base64") },
  };
}
const textFile = (text = "a,b\n1,2\n", name = "表.csv") =>
  file(name, "text/csv", Buffer.from(text), { text });
const pngFile = (length = 16) => {
  const data = Buffer.alloc(length);
  latin1("\x89PNG\r\n\x1a\n").copy(data);
  return file("a.png", "image/png", data);
};
const accepts = (...parts) => parseSubmission(message(parts), fileLimits);
const rejects = (parts, code, policy = fileLimits) =>
  assert.throws(
    () => parseSubmission(message(parts), policy),
    (e) => e.code === code,
  );

test("text, PNG, PDF and the other listed types are accepted with their content", () => {
  const parts = [
    textFile(),
    pngFile(),
    file("a.pdf", "application/pdf", latin1("%PDF-1.7\n")),
    file("a.json", "application/json", Buffer.from("{}")),
  ];
  assert.deepEqual(accepts(...parts).body.parts, parts);
  for (const [type, head] of [
    ["image/jpeg", "\xff\xd8\xff\xe0"],
    ["image/webp", "RIFF\x04\0\0\0WEBP"],
    ["image/gif", "GIF87a"],
    ["image/gif", "GIF89a"],
  ])
    accepts(file("a", type, latin1(head)));
  accepts(file("a", "text/x_custom", Buffer.from("x")));
});
test("file parts are refused with invalid_contract without file limits", () => {
  rejects([textFile()], "invalid_contract", limits);
  rejects([pngFile()], "invalid_contract", limits);
});
test("declared size and SHA-256 must match the content", () => {
  const part = textFile();
  rejects([{ ...part, size: part.size + 1 }], "file_size_mismatch");
  rejects([{ ...part, sha256: "0".repeat(64) }], "file_sha256_mismatch");
  for (const key of ["size", "sha256", "name", "media_type", "content"]) {
    const missing = { ...part };
    delete missing[key];
    rejects([missing], "invalid_contract");
  }
  for (const content of [{}, { text: "a", base64: "YQ==" }, { url: "x" }])
    rejects([{ ...part, content }], "invalid_contract");
});
test("unlisted media types are refused", () => {
  for (const type of [
    "application/zip",
    "image/svg+xml",
    "text/plain; charset=utf-8",
    "IMAGE/PNG",
    "constructor",
  ])
    rejects([file("a", type, Buffer.from("x"))], "unsupported_file_type");
});
test("images and PDF must start with the bytes of their type", () => {
  for (const type of [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "application/pdf",
  ])
    rejects([file("a", type, Buffer.from("plain"))], "file_type_mismatch");
});
test("text files must be UTF-8 without NUL", () => {
  for (const data of [Buffer.from([0xff, 0xfe]), Buffer.from("a\0b")])
    rejects([file("a.txt", "text/plain", data)], "invalid_file_content");
  rejects(
    [file("a.txt", "text/plain", Buffer.from("\ufffd"), { text: "\ud800" })],
    "invalid_file_content",
  );
});
test("only canonical base64 is accepted", () => {
  const data = Buffer.from("a>?a");
  assert.equal(data.toString("base64"), "YT4/YQ==");
  for (const base64 of [
    "YT4/YQ",
    "YT4_YQ==",
    "YT4/\nYQ==",
    "YT4/YR==",
    "!!!!",
  ])
    rejects(
      [file("a.txt", "text/plain", data, { base64 })],
      "invalid_file_content",
    );
});
test("file names that are paths, controls, empty or over 255 bytes are refused", () => {
  for (const name of [
    "",
    ".",
    "..",
    "a..b",
    "a/b",
    "a\\b",
    "a\nb",
    "a\u007f",
    "a\u0085",
    "a\ud800",
    "a".repeat(256),
    "あ".repeat(85) + "a",
  ])
    rejects([textFile("x", name)], "invalid_file_name");
  for (const name of ["a".repeat(255), "あ".repeat(85), ".env", "😀.txt"])
    accepts(textFile("x", name));
});
test("file limits pass exactly at the cap and fail one byte over", () => {
  const over = (...parts) => rejects(parts, "capacity_exceeded");
  accepts(textFile("a".repeat(64)));
  over(textFile("a".repeat(65)));
  accepts(file("a", "text/plain", Buffer.alloc(64, "a")));
  over(file("a", "text/plain", Buffer.alloc(65, "a")));
  accepts(pngFile(96));
  over(pngFile(97));
  accepts(pngFile(96), pngFile(96), pngFile(8));
  over(pngFile(96), pngFile(96), pngFile(9));
  const small = textFile("x");
  accepts(small, small, small, small);
  over(small, small, small, small, small);
});
test("file content counts toward neither envelope_bytes nor text_bytes", () => {
  const parts = [textFile("a".repeat(64)), pngFile(96)];
  const bare = structuredClone(message(parts));
  for (const part of bare.body.parts) delete part.content;
  const envelope_bytes = Buffer.byteLength(JSON.stringify(bare));
  const policy = { ...fileLimits, text_bytes: 1, envelope_bytes };
  parseSubmission(message(parts), policy);
  rejects(parts, "capacity_exceeded", {
    ...policy,
    envelope_bytes: envelope_bytes - 1,
  });
});
test("comparison identifies files by name, type, size and SHA-256", () => {
  const compare = (part) =>
    comparisonMaterial("sender-a", message([part]), fileLimits);
  const base = compare(textFile("abc"));
  for (const part of [
    textFile("abd"),
    textFile("abcd"),
    textFile("abc", "other.csv"),
    { ...textFile("abc"), media_type: "text/plain" },
  ])
    assert.notEqual(base, compare(part));
  const [compared] = JSON.parse(base).body.parts;
  assert.deepEqual(Object.keys(compared), [
    "media_type",
    "name",
    "sha256",
    "size",
    "type",
  ]);
});
test("invalid file limits fail closed", () => {
  for (const files of [
    undefined,
    null,
    {},
    { ...fileLimits.files, count: 0 },
    { ...fileLimits.files, extra: 1 },
  ])
    assert.throws(
      () => parseSubmission(message([textFile()]), { ...limits, files }),
      (e) => e.code === "invalid_limits",
    );
});
