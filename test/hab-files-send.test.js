import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { habAgentDescriptions } from "../src/hab/agent-tools.ts";
import { LocalAudit } from "../src/local-audit.ts";
import { HOST_FILE_LIMITS } from "../src/messaging/contract.ts";
import { setup } from "./hab-files-fixtures.js";

// Sending files over the agent MCP (ADR-041): hab_send and hab_reply take `files`.
const KIB = 1024;
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const text = (name, value) => ({
  name,
  media_type: "text/plain",
  text: value,
});
const binary = (name, media_type, data) => ({
  name,
  media_type,
  base64: data.toString("base64"),
});
const PNG_HEAD = Buffer.from("89504e470d0a1a0a", "hex");
const padded = (head, size) =>
  Buffer.concat([head, Buffer.alloc(size - head.length, 0x53)]);
const TEXT = "SECRET-TEXT 一行目\n\u0001二行目\n";
const PNG = padded(PNG_HEAD, 64);
const PDF = Buffer.from("%PDF-1.7\nSECRET-PDF\n%%EOF\n");
const FILES = [
  text("secret-name-note.txt", TEXT),
  binary("secret-name-image.png", "image/png", PNG),
  binary("secret-name-doc.pdf", "application/pdf", PDF),
];
const bytesOf = (file) =>
  file.text !== undefined
    ? Buffer.from(file.text)
    : Buffer.from(file.base64, "base64");

const audit = (f) => readFileSync(join(f.dir, "audit", "audit.jsonl"), "utf8");
const sentLines = (f) =>
  audit(f)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((line) => line.category === "file_sent")
    .map((line) => line.file);
const meta = (files) =>
  files.map((file) => ({
    size: bytesOf(file).length,
    media_type: file.media_type,
    sha256: sha256(bytesOf(file)),
  }));

const send = async (f, who, to, files, extra = {}) =>
  f.call(who, "hab_send", {
    to: `${to}@${to}.hab`,
    text: "see the files",
    files,
    ...extra,
  });
const ok = (result) => {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent;
};

async function assertReceived(f, who, from, message_id, files) {
  for (const [position, file] of files.entries()) {
    const result = await f.call(who, "hab_file", {
      sender_id: f.ids[from],
      message_id,
      position,
    });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const part = result.content[1];
    const got =
      part.type === "text"
        ? Buffer.from(part.text)
        : Buffer.from(part.data ?? part.resource.blob, "base64");
    assert.ok(got.equals(bytesOf(file)), `file ${position}`);
  }
}

test("text, PNG and PDF sent by hab_send and hab_reply arrive unchanged", async (t) => {
  const f = await setup(t, { accept: ["a", "b"] });
  const sent = ok(await send(f, "a", "b", FILES));
  await assertReceived(f, "b", "a", sent.message_id, FILES);
  const reply = ok(
    await f.call("b", "hab_reply", {
      message_id: sent.message_id,
      text: "back to you",
      files: FILES,
    }),
  );
  await assertReceived(f, "a", "b", reply.message_id, FILES);

  assert.deepEqual(sentLines(f), [...meta(FILES), ...meta(FILES)]);
  for (const secret of [
    "secret-name",
    "SECRET",
    PNG.toString("base64"),
    PDF.toString("base64"),
  ])
    assert.ok(!audit(f).includes(secret), secret);
});

test("one message at every limit passes", async (t) => {
  const f = await setup(t);
  // Four files, 2 MiB in all; control characters are the longest JSON form of text.
  const files = [
    binary("a.png", "image/png", padded(PNG_HEAD, 1024 * KIB)),
    binary("b.pdf", "application/pdf", padded(PDF, 512 * KIB)),
    text("c.txt", "\u0001".repeat(256 * KIB)),
    text("d.txt", "\u0002".repeat(256 * KIB)),
  ];
  const sent = ok(await send(f, "a", "b", files));
  await assertReceived(f, "b", "a", sent.message_id, files);
});

test("refusals say what to change, send nothing and audit no file", async (t) => {
  const f = await setup(t);
  const small = text("secret-name.txt", "SECRET");
  const large = (size) => text("secret-name.txt", "S".repeat(size));
  const png = (size) =>
    binary("secret-name.png", "image/png", padded(PNG_HEAD, size));
  const cases = [
    ["c", [small], "files_not_accepted", /without files/],
    ["b", [large(256 * KIB + 1)], "file_too_large", /smaller/],
    ["b", [png(1024 * KIB + 1)], "file_too_large", /smaller/],
    ["b", [png(1024 * KIB), png(1024 * KIB), small], "file_too_large", /fewer/],
    [
      "b",
      [binary("secret-name.zip", "application/zip", Buffer.from("PK"))],
      "unsupported_file_type",
      /image\/png/,
    ],
    [
      "b",
      [binary("secret-name.png", "image/png", Buffer.from("SECRET"))],
      "file_type_mismatch",
      /actual content/,
    ],
    ["b", [text("../secret-name", "x")], "invalid_file_name", /plain name/],
    ["b", [{ ...small, size: 1 }], "file_size_mismatch", /Omit size/],
    [
      "b",
      [{ ...small, sha256: "0".repeat(64) }],
      "file_sha256_mismatch",
      /Omit sha256/,
    ],
    ["b", Array(5).fill(small), "invalid_request", /field/],
    ["b", [{ ...small, base64: "eA==" }], "invalid_request", /field/],
  ];
  for (const [to, files, code, fix] of cases) {
    const result = await send(f, "a", to, files);
    assert.equal(result.isError, true, code);
    assert.equal(result.structuredContent.error, code);
    assert.match(result.structuredContent.message, fix);
    assert.ok(!JSON.stringify(result).includes("secret-name"), code);
  }
  const inbox = ok(await f.call("b", "hab_inbox"));
  assert.deepEqual(inbox.messages, []);

  // The sender does not accept files, so a reply to it may not carry any.
  const sent = ok(await send(f, "a", "b", []));
  const refused = await f.call("b", "hab_reply", {
    message_id: sent.message_id,
    text: "no",
    files: [small],
  });
  assert.equal(refused.structuredContent.error, "files_not_accepted");
  assert.deepEqual(sentLines(f), []);
  assert.ok(!audit(f).includes("secret-name"));
  assert.ok(!audit(f).includes("SECRET"));
});

test("wrapped base64 and a large unsupported type are refused for their own cause", async (t) => {
  const f = await setup(t);
  const png = binary("a.png", "image/png", padded(PNG_HEAD, 1040000));
  const wrapped = { ...png, base64: png.base64.replace(/.{76}/g, "$&\n") };
  const zip = binary(
    "a.zip",
    "application/zip",
    Buffer.alloc(HOST_FILE_LIMITS.total_bytes + 1),
  );
  for (const [file, code] of [
    [wrapped, "invalid_file_content"],
    [zip, "unsupported_file_type"],
  ]) {
    const result = await send(f, "a", "b", [file]);
    assert.equal(result.structuredContent.error, code);
  }
  assert.deepEqual(sentLines(f), []);
});

for (const first of ["file_sent", "tool_succeeded"])
  test(`an audit sink broken from ${first} on keeps the receipt and says not to send again`, async (t) => {
    const f = await setup(t, { accept: ["a", "b"] });
    const record = LocalAudit.prototype.record;
    let broken = false;
    const mock = t.mock.method(
      LocalAudit.prototype,
      "record",
      function (...args) {
        broken ||= args[0] === first;
        if (broken) throw new Error("Audit unavailable");
        return record.apply(this, args);
      },
    );
    // The sink works again for the next request, then breaks at the same point.
    const call = async (...args) => {
      broken = false;
      const result = ok(await f.call(...args));
      assert.ok(broken, "the sink broke during the call");
      assert.match(result.audit_warning, /do not send it again/);
      return result;
    };
    const file = text("a.txt", "x");
    const sent = await call("a", "hab_send", {
      to: "b@b.hab",
      text: "see the files",
      files: [file],
    });
    await call("b", "hab_reply", {
      message_id: sent.message_id,
      text: "back",
      files: [file],
    });
    mock.mock.restore();
    await assertReceived(f, "b", "a", sent.message_id, [file]);
  });

test("only a host with `files` takes `files` on hab_send and hab_reply", async (t) => {
  const plain = await setup(t, { files: false });
  const filed = await setup(t);
  const without = await plain.tools();
  const withFiles = await filed.tools();
  for (const name of ["hab_send", "hab_reply"]) {
    const before = without.find((tool) => tool.name === name);
    const after = withFiles.find((tool) => tool.name === name);
    assert.equal(before.description, habAgentDescriptions[name]);
    assert.equal("files" in before.inputSchema.properties, false);
    for (const limit of [
      /4 files/,
      /2 MiB together/,
      /256 KiB/,
      /1 MiB each/,
      /PNG, JPEG, WebP, GIF and PDF/,
    ])
      assert.match(after.description, limit);
    const { files, ...rest } = after.inputSchema.properties;
    assert.deepEqual(rest, before.inputSchema.properties);
    assert.deepEqual(after.inputSchema.required, before.inputSchema.required);
    assert.equal(files.type, "array");
    assert.deepEqual(files.items.required, ["name", "media_type"]);
    assert.equal(after.inputSchema.type, "object");
    assert.ok(!JSON.stringify(after.inputSchema).includes("$schema"));
    for (const key of ["oneOf", "anyOf", "allOf"])
      assert.equal(key in after.inputSchema, false, key);
  }
  const result = await send(plain, "a", "b", [text("a.txt", "x")]);
  assert.equal(result.isError, true);
});
