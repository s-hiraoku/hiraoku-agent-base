import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dashboardTraffic } from "../src/admin/traffic.ts";
import { SqliteDelivery } from "../src/delivery/sqlite-delivery.ts";
import { hostAdminStatus } from "../src/host/admin.ts";
import {
  createHostBackup,
  prepareMigrationTarget,
} from "../src/host/backup.ts";
import { startHost } from "../src/host/start.ts";
import {
  comparisonMaterial,
  READ_BODY_RETENTION_MS,
  RECORD_RETENTION_MS,
} from "../src/messaging/contract.ts";
import { queue } from "./delivery-fixture.js";
import { fixture as hostFixture } from "./host-service-fixtures.js";
import { limits, message } from "./mcp-http-fixtures.js";

// File storage of the SQLite delivery store (ADR-041).
const fileLimits = {
  ...limits,
  files: {
    text_file_bytes: 256,
    binary_file_bytes: 256,
    count: 4,
    total_bytes: 512,
  },
};
const agents = ["a", "b", "c", "d"];
const files = {
  accept: agents,
  max_unread_bytes_per_recipient: 100,
  max_total_bytes: 150,
};
const authorization = {
  authorize(context, operation) {
    if (context === "ops")
      return operation === "maintenance" ? { agent_id: "ops" } : undefined;
    return agents.includes(context) ? { agent_id: context } : undefined;
  },
};

function privateDirectory(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "delivery-files-")));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** `open()` closes the current handle and opens the same file with other options. */
function setup(t, path = join(privateDirectory(t), "delivery.sqlite")) {
  let store;
  const base = {
    ...queue,
    path,
    fingerprint_key: new Uint8Array(32).fill(62),
    limits: fileLimits,
    authorization,
    files,
  };
  const open = (patch = {}) => {
    store?.close();
    store = SqliteDelivery.open({ ...base, ...patch });
    return store;
  };
  t.after(() => store?.close());
  const query = (action) => {
    const raw = new DatabaseSync(path);
    try {
      return action(raw);
    } finally {
      raw.close();
    }
  };
  return {
    path,
    open,
    exec: (sql) => query((raw) => raw.exec(sql)),
    all: (sql) => query((raw) => raw.prepare(sql).all()),
  };
}

let entropy = 0;
const next = (parts, patch = {}) => ({
  ...message((++entropy).toString(16).padStart(32, "0")),
  ...(parts ? { body: { parts } } : {}),
  ...patch,
});
function file(name, text, encoding = "text") {
  const data = Buffer.from(text);
  return {
    type: "file",
    name,
    media_type: "text/plain",
    size: data.byteLength,
    sha256: createHash("sha256").update(data).digest("hex"),
    content:
      encoding === "text" ? { text } : { base64: data.toString("base64") },
  };
}
const note = { type: "text", text: "see the files" };
const sized = (bytes) => file("sized.txt", "x".repeat(bytes));
const submit = (store, input, sender = "a") =>
  store.admit(sender, structuredClone(input));
const inbox = (store, options = {}) =>
  store.readInboxWithAuthorization("b", authorization, {
    limit: 10,
    include_read: false,
    ...options,
  });
const read = (store, input, position = 0, context = "b", sender_id = "a") =>
  store.readFileWithAuthorization(
    context,
    { sender_id, message_id: input.message_id, position },
    authorization,
  );
const version = (db) => db.all("SELECT version FROM delivery_meta")[0].version;
const fileRows = (db) =>
  db.all("SELECT * FROM delivery_files ORDER BY message_id,position");
const tables = (db) =>
  db
    .all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .map((row) => row.name);

test("content goes to delivery_files, parts come back in order and body quotas ignore it", (t) => {
  const db = setup(t);
  const store = db.open();
  const parts = [
    file("first.txt", "\ufeffFIRST-CONTENT"),
    note,
    file("second.txt", "SECOND-CONTENT", "base64"),
  ];
  const input = next(parts);
  submit(store, input);
  const [row] = db.all("SELECT body,body_bytes FROM delivery_messages");
  assert.ok(!row.body.includes("FIRST-CONTENT"));
  assert.ok(!row.body.includes(parts[2].content.base64));
  assert.equal(row.body_bytes, Buffer.byteLength(row.body));
  assert.deepEqual(
    fileRows(db).map((r) => [r.position, r.name, r.size]),
    [
      [0, "first.txt", parts[0].size],
      [1, "second.txt", parts[2].size],
    ],
  );
  assert.deepEqual(read(store, input, 1), parts[2]);
  assert.deepEqual(store.pollWithAuthorization("b", authorization).message, {
    ...input,
    sender_id: "a",
  });
});

test("a version 1 store with unread and read mail migrates and both stay readable", (t) => {
  const db = setup(t);
  let store = db.open({ files: undefined });
  const seen = next();
  const unseen = next();
  submit(store, seen);
  inbox(store);
  submit(store, unseen);
  assert.equal(version(db), 1);
  assert.ok(!tables(db).includes("delivery_files"));

  store = db.open();
  assert.equal(version(db), 2);
  assert.deepEqual(
    inbox(store, { include_read: true }).map((m) => [m.message_id, m.new]),
    [
      [unseen.message_id, true],
      [seen.message_id, false],
    ],
  );
  const attached = next([sized(8)]);
  submit(store, attached);
  assert.equal(read(store, attached).size, 8);
});

test("file content already inline in a version 1 store stays readable", (t) => {
  const db = setup(t);
  let store = db.open({ files: undefined });
  const input = next();
  submit(store, input);
  // Earlier version 1 code kept the whole part, content included, in the body.
  const inline = { ...input, body: { parts: [file("old.txt", "inline")] } };
  const fingerprint = createHmac("sha256", new Uint8Array(32).fill(62))
    .update("submission:" + comparisonMaterial("a", inline, fileLimits))
    .digest("hex");
  db.exec(
    `UPDATE delivery_messages SET body='${JSON.stringify({ sender_id: "a", message: inline })}',fingerprint='${fingerprint}'`,
  );

  for (const patch of [{ files: undefined }, {}]) {
    store = db.open(patch);
    assert.equal(inbox(store, { peek: true })[0].message_id, input.message_id);
    assert.deepEqual(read(store, input), inline.body.parts[0]);
  }
  assert.equal(inbox(store)[0].message_id, input.message_id);
});

test("a store without `files` stays at version 1 and refuses file parts", (t) => {
  const db = setup(t);
  const store = db.open({ files: undefined });
  assert.throws(() => submit(store, next([sized(8)])), {
    code: "invalid_contract",
  });
  submit(store, next());
  assert.equal(version(db), 1);
  assert.ok(!tables(db).includes("delivery_files"));
});

test("a failed migration leaves the version 1 store as it was", (t) => {
  const db = setup(t);
  db.open({ files: undefined });
  db.exec(
    "CREATE TRIGGER fail BEFORE UPDATE ON delivery_meta BEGIN SELECT RAISE(ABORT,'injected'); END",
  );
  const before = db.all("SELECT type,name FROM sqlite_master ORDER BY name");
  assert.throws(() => db.open(), /injected/);
  assert.equal(version(db), 1);
  assert.deepEqual(
    db.all("SELECT type,name FROM sqlite_master ORDER BY name"),
    before,
  );
});

test("an admission that fails partway keeps neither body nor files", (t) => {
  const db = setup(t);
  const store = db.open();
  db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON delivery_files WHEN NEW.position=1 BEGIN SELECT RAISE(ABORT,'injected'); END",
  );
  assert.throws(
    () => submit(store, next([sized(4), sized(5)])),
    /injected/,
  );
  assert.equal(db.all("SELECT * FROM delivery_messages").length, 0);
  assert.equal(fileRows(db).length, 0);
});

test("a resend with the same ID adds no file and another file conflicts", (t) => {
  const db = setup(t);
  const store = db.open();
  const input = next([sized(60)]);
  const receipt = submit(store, input);
  assert.deepEqual(submit(store, input), receipt);
  assert.equal(fileRows(db).length, 1);
  assert.throws(
    () => submit(store, { ...input, body: { parts: [sized(61)] } }),
    { code: "idempotency_conflict" },
  );
});

test("only the recipient reads a file, by sender, message and position", (t) => {
  const db = setup(t);
  const store = db.open();
  const input = next([file("mine.txt", "from a")]);
  const sameId = { ...input, body: { parts: [file("his.txt", "from c")] } };
  submit(store, input);
  submit(store, sameId, "c");
  assert.equal(read(store, input).name, "mine.txt");
  assert.equal(read(store, input, 0, "b", "c").name, "his.txt");
  for (const other of ["a", "d"])
    assert.throws(() => read(store, input, 0, other), { code: "not_found" });
  assert.throws(() => read(store, input, 0, "stranger"), { code: "forbidden" });
  assert.throws(() => read(store, input, 1), { code: "not_found" });
  assert.throws(() => read(store, input, -1), { code: "invalid_request" });
  // Reading a file does not read the message.
  assert.equal(inbox(store).length, 2);
  assert.equal(read(store, input).name, "mine.txt");
});

test("read retention, expiry, ACK and purge remove names and content", (t) => {
  const db = setup(t);
  const store = db.open();
  const released = (input, marker) => {
    const [row] = db.all(
      `SELECT * FROM delivery_files WHERE message_id='${input.message_id}'`,
    );
    assert.deepEqual(
      [row.name, row.media_type, row.content],
      [null, null, null],
    );
    assert.equal(row.size, input.body.parts[0].size);
    assert.equal(row.sha256, input.body.parts[0].sha256);
    const bytes = readFileSync(db.path);
    assert.ok(!bytes.includes(marker + "-name"));
    assert.ok(!bytes.includes(marker + "-content"));
    assert.throws(() => read(store, input), { code: "not_found" });
  };
  const marked = (marker) =>
    next([file(marker + "-name", marker + "-content")]);

  const seen = marked("seen");
  submit(store, seen);
  inbox(store);
  assert.equal(read(store, seen).name, "seen-name");
  db.exec(
    `UPDATE delivery_messages SET acked_at=acked_at-${READ_BODY_RETENTION_MS}`,
  );
  store.maintain("ops");
  released(seen, "seen");

  const overdue = marked("overdue");
  submit(store, overdue);
  db.exec("UPDATE delivery_messages SET expires_at=0 WHERE state='pending'");
  store.maintain("ops");
  released(overdue, "overdue");

  const acked = marked("acked");
  submit(store, acked);
  const delivery = store.pollWithAuthorization("b", authorization);
  store.ackWithAuthorization(
    "b",
    {
      sender_id: "a",
      message_id: acked.message_id,
      generation: delivery.generation,
      lease_token: delivery.lease_token,
      request_id: "ack-file",
    },
    authorization,
  );
  released(acked, "acked");

  // The forced expiry is restored: collection holds a record whose ID disagrees with it.
  db.exec(
    `UPDATE delivery_messages SET expires_at=${Date.parse(overdue.expires_at)},retain_until=-${RECORD_RETENTION_MS}`,
  );
  assert.equal(store.maintain("ops").purged, 3);
  assert.equal(fileRows(db).length, 0);
});

test("unread quota per recipient and total quota refuse the whole message", (t) => {
  const db = setup(t);
  const store = db.open();
  const full = { code: "capacity_exceeded" };
  submit(store, next([sized(100)]));
  assert.throws(() => submit(store, next([note, sized(1)])), full);
  // Body quotas are separate: text still arrives, and another recipient has its own quota.
  submit(store, next());
  assert.throws(
    () => submit(store, next([sized(51)], { recipient_id: "c" })),
    full,
  );
  submit(store, next([sized(50)], { recipient_id: "c" }));
  assert.equal(db.all("SELECT * FROM delivery_messages").length, 3);
  assert.equal(fileRows(db).length, 2);

  // A read file leaves the unread quota but stays in the total until it is released.
  inbox(store);
  assert.throws(() => submit(store, next([sized(1)])), full);
  db.exec(
    `UPDATE delivery_messages SET acked_at=acked_at-${READ_BODY_RETENTION_MS} WHERE state='acked'`,
  );
  submit(store, next([sized(100)]));
});

test("accepted files stay readable after limits are lowered or `files` is removed", (t) => {
  const db = setup(t);
  let store = db.open();
  const input = next([sized(40), sized(41)]);
  submit(store, input);
  const lowered = {
    text_file_bytes: 1,
    binary_file_bytes: 1,
    count: 1,
    total_bytes: 1,
  };
  for (const patch of [
    {
      limits: { ...limits, files: lowered },
      files: {
        accept: [],
        max_unread_bytes_per_recipient: 1,
        max_total_bytes: 1,
      },
    },
    { limits, files: undefined },
  ]) {
    store = db.open(patch);
    assert.equal(read(store, input, 1).size, 41);
    assert.equal(inbox(store, { peek: true })[0].message_id, input.message_id);
  }
  assert.equal(version(db), 2);
  // Body delivery still works, and release still removes content, without `files`.
  submit(store, next());
  assert.equal(inbox(store).length, 2);
  db.exec(
    `UPDATE delivery_messages SET acked_at=acked_at-${READ_BODY_RETENTION_MS}`,
  );
  store.maintain("ops");
  assert.ok(fileRows(db).every((row) => row.content === null));
});

test("a retry of an accepted file message keeps its receipt after the file settings change", (t) => {
  const db = setup(t);
  let store = db.open();
  const input = next([sized(40), sized(41)]);
  const receipt = submit(store, input);
  const other = { ...input, body: { parts: [sized(40), sized(42)] } };
  const lowered = (patch) => ({
    limits: { ...limits, files: { ...fileLimits.files, ...patch } },
  });
  for (const [patch, code] of [
    [{ limits, files: undefined }, "invalid_contract"],
    [{ files: undefined }, "invalid_contract"],
    [{ limits }, "invalid_contract"],
    [lowered({ text_file_bytes: 1 }), "capacity_exceeded"],
    [lowered({ count: 1 }), "capacity_exceeded"],
    [lowered({ total_bytes: 80 }), "capacity_exceeded"],
    [{ files: { ...files, accept: [] } }, "files_not_accepted"],
  ]) {
    store = db.open(patch);
    assert.deepEqual(submit(store, input), receipt);
    assert.throws(() => submit(store, other), {
      code: "idempotency_conflict",
    });
    assert.throws(() => submit(store, next(input.body.parts)), { code });
    assert.throws(() => submit(store, input, "stranger"), {
      code: "forbidden",
    });
  }
  assert.equal(db.all("SELECT * FROM delivery_messages").length, 1);
  assert.equal(fileRows(db).length, 2);
});

test("reading a file of an expired message removes its body, name and content", (t) => {
  const db = setup(t);
  const store = db.open();
  const input = next([file("overdue-name", "overdue-content")]);
  submit(store, input);
  db.exec("UPDATE delivery_messages SET expires_at=0");
  assert.throws(() => read(store, input, 0, "stranger"), { code: "forbidden" });
  assert.throws(() => read(store, input), { code: "not_found" });
  const [row] = db.all("SELECT state,body FROM delivery_messages");
  assert.deepEqual([row.state, row.body], ["expired", null]);
  const [stored] = fileRows(db);
  assert.deepEqual(
    [stored.name, stored.media_type, stored.content],
    [null, null, null],
  );
  const bytes = readFileSync(db.path);
  assert.ok(!bytes.includes("overdue-name"));
  assert.ok(!bytes.includes("overdue-content"));
});

test("a version 2 store works with the host, admin, dashboard, backup and restore", async (t) => {
  const f = await hostFixture(t);
  await (await startHost(f.configPath)).close();
  const hostKey = Buffer.from("22".repeat(32), "hex");
  const source = setup(t, join(f.config.directory, "delivery.sqlite"));
  let store = source.open({ fingerprint_key: hostKey });
  const input = next([file("kept.txt", "unread file")]);
  submit(store, input);
  store.close();

  await (await startHost(f.configPath)).close();
  assert.ok(hostAdminStatus(f.configPath));
  assert.equal(
    dashboardTraffic(f.configPath).buckets.reduce((n, b) => n + b.accepted, 0),
    1,
  );
  const root = privateDirectory(t);
  const backupDir = join(root, "bundle");
  createHostBackup({
    configPath: f.configPath,
    outDir: backupDir,
    includeSecrets: true,
  });
  const stateDir = join(root, "state");
  const prepared = prepareMigrationTarget({
    backupDir,
    stateDir,
    configDir: join(root, "etc"),
    auditDir: join(root, "logs"),
  });
  await (await startHost(prepared.config_path)).close();
  store = setup(t, join(stateDir, "delivery.sqlite")).open({
    fingerprint_key: hostKey,
  });
  assert.deepEqual(read(store, input), input.body.parts[0]);
});
