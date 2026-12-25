import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  hostAdminConnect,
  hostAdminRename,
  hostAdminStatus,
} from "../src/host/admin.ts";
import {
  createHostBackup,
  prepareMigrationTarget,
} from "../src/host/backup.ts";
import { readHostConfig } from "../src/host/config.ts";
import { createSqliteDelivery } from "../src/host/delivery.ts";
import { LocalBearerAuthority } from "../src/host/local-auth.ts";
import { startHostServer } from "../src/host/server.ts";
import { startHost } from "../src/host/start.ts";
import {
  HOST_FILE_LIMITS,
  parseSubmission,
} from "../src/messaging/contract.ts";
import { fixture } from "./host-service-fixtures.js";
import { limits, message } from "./mcp-http-fixtures.js";

// The host config's `files` section (ADR-041).
// Four 256 KiB text files of control characters, six bytes each in JSON, plus the envelope.
const MINIMUM_HTTP_BYTES = 4 * 256 * 1024 * 6 + 32768;
const tokens = { a: "a".repeat(64), b: "b".repeat(64), c: "c".repeat(64) };

async function setup(t) {
  const f = await fixture(t);
  f.config.http.max_request_bytes = MINIMUM_HTTP_BYTES;
  f.config.http.max_response_bytes = MINIMUM_HTTP_BYTES;
  f.config.registry.agent_rename = true;
  const save = () => f.write("service.local.json", f.config);
  save();
  return { ...f, save };
}

/** The host as `startHost` composes it, keeping the service so a test can submit to it. */
async function start(f) {
  const { config, readCredentials, ...keys } = readHostConfig(f.configPath);
  const auth = new LocalBearerAuthority(readCredentials);
  const factory = createSqliteDelivery(
    config.delivery,
    keys.delivery_fingerprint_key,
    config.files,
  );
  let service;
  const host = await startHostServer({
    directory: config.directory,
    port: config.port,
    limits: config.limits,
    registry: {
      ...config.registry,
      fingerprint_key: keys.registry_fingerprint_key,
    },
    http: config.http,
    authority: auth.authority,
    verify: auth.verify,
    audit: { record() {} },
    delivery: async (dependencies) => {
      const opened = await factory(dependencies);
      service = opened.service;
      return opened;
    },
  });
  const submit = async (name, input) =>
    service.submit(
      await auth.verify({
        authorization: `Bearer ${tokens[name]}`,
        resource: host.url,
        signal: new AbortController().signal,
      }),
      structuredClone(input),
    );
  return { host, submit };
}

/** Three connected addresses; returns the running host and their agent IDs. */
async function connected(t) {
  const f = await setup(t);
  let running = await start(f);
  t.after(() => running.host.close());
  f.config.port = Number(new URL(running.host.url).port);
  f.save();
  const now = Date.now();
  f.write("credentials.local.json", {
    version: 1,
    credentials: Object.entries(tokens).map(([name, token]) => ({
      sha256: createHash("sha256").update(token).digest("hex"),
      principal: {
        issuer: "urn:synthetic:local",
        audience: running.host.url,
        subject: `synthetic-${name}`,
        client_id: `client-${name}`,
        connection_id: `conn-${name}`,
      },
      issued_at: new Date(now - 1000).toISOString(),
      expires_at: new Date(now + 600000).toISOString(),
    })),
  });
  const ids = Object.fromEntries(
    Object.keys(tokens).map((name) => [
      name,
      hostAdminConnect(f.configPath, {
        address: `${name}@${name}.hab`,
        connection_id: `conn-${name}`,
      }).address.agent_id,
    ]),
  );
  return {
    ...f,
    ids,
    submit: (name, input) => running.submit(name, input),
    async restart() {
      await running.host.close();
      running = await start(f);
    },
  };
}

let entropy = 0;
const next = (recipient_id, parts) => ({
  ...message((++entropy).toString(16).padStart(32, "0")),
  recipient_id,
  ...(parts ? { body: { parts } } : {}),
});
const file = {
  type: "file",
  name: "note.txt",
  media_type: "text/plain",
  size: 4,
  sha256: createHash("sha256").update("note").digest("hex"),
  content: { text: "note" },
};
const access = (configPath) =>
  Object.fromEntries(
    hostAdminStatus(configPath).addresses.map((a) => [a.address, a.files]),
  );
const storeVersion = (directory) => {
  const db = new DatabaseSync(join(directory, "delivery.sqlite"), {
    readOnly: true,
  });
  try {
    return db.prepare("SELECT version FROM delivery_meta").get().version;
  } finally {
    db.close();
  }
};

test("only listed recipients take files, across a rename, until removed and restarted", async (t) => {
  const f = await connected(t);
  // No `files` section yet: the contract refuses file parts as before.
  await assert.rejects(f.submit("a", next(f.ids.b, [file])), {
    code: "invalid_contract",
  });
  f.config.files = { accept: [f.ids.b] };
  f.save();
  await f.restart();
  assert.deepEqual(access(f.configPath), {
    "a@a.hab": "refuse",
    "b@b.hab": "accept",
    "c@c.hab": "refuse",
  });
  const accepted = next(f.ids.b, [file]);
  const receipt = await f.submit("a", accepted);
  await assert.rejects(f.submit("a", next(f.ids.c, [file])), {
    code: "files_not_accepted",
  });
  await f.submit("a", next(f.ids.c));

  const agent = hostAdminStatus(f.configPath).addresses.find(
    (a) => a.agent_id === f.ids.b,
  );
  hostAdminRename(f.configPath, {
    request_id: "rename-b",
    agent_id: f.ids.b,
    expected_epoch: agent.epoch,
    expected_address: "b@b.hab",
    bot_name: "renamed",
  });
  assert.equal(access(f.configPath)["renamed@b.hab"], "accept");
  await f.submit("a", next(f.ids.b, [file]));

  f.config.files = { accept: [] };
  f.save();
  await f.restart();
  assert.equal(access(f.configPath)["renamed@b.hab"], "refuse");
  await assert.rejects(f.submit("a", next(f.ids.b, [file])), {
    code: "files_not_accepted",
  });
  // A retry of an accepted message is not a new send.
  assert.deepEqual(await f.submit("a", accepted), receipt);
  await f.submit("a", next(f.ids.b));
});

test("startHost opens file storage only with a `files` section", async (t) => {
  const f = await setup(t);
  await (await startHost(f.configPath)).close();
  assert.equal(storeVersion(f.config.directory), 1);
  f.config.files = { accept: [] };
  f.save();
  await (await startHost(f.configPath)).close();
  assert.equal(storeVersion(f.config.directory), 2);
});

test("`files` needs HTTP limits that hold a full message", async (t) => {
  const f = await setup(t);
  f.config.files = { accept: [] };
  for (const key of ["max_request_bytes", "max_response_bytes"]) {
    f.config.http[key] = MINIMUM_HTTP_BYTES - 1;
    f.save();
    await assert.rejects(startHost(f.configPath), {
      reason: "config_invalid",
      fields: [`http.${key}`],
    });
    f.config.http[key] = MINIMUM_HTTP_BYTES;
  }
  // Without the section the same limits are fine.
  delete f.config.files;
  f.config.http.max_request_bytes = 65536;
  f.save();
  assert.equal(readHostConfig(f.configPath).config.files, undefined);
});

test("`files` needs an audit size that holds a file record", async (t) => {
  const f = await setup(t);
  f.config.files = { accept: [] };
  f.config.audit_max_bytes = 511;
  f.save();
  await assert.rejects(startHost(f.configPath), {
    reason: "config_invalid",
    fields: ["audit_max_bytes"],
  });
  // Without the section the same size is accepted.
  delete f.config.files;
  f.save();
  assert.equal(readHostConfig(f.configPath).config.files, undefined);
});

test("the minimum HTTP limit holds the largest escaped text files", () => {
  const text = "\u0001".repeat(HOST_FILE_LIMITS.text_file_bytes);
  const full = {
    ...file,
    size: text.length,
    sha256: createHash("sha256").update(text).digest("hex"),
    content: { text },
  };
  const submission = parseSubmission(
    next("recipient", Array(HOST_FILE_LIMITS.count).fill(full)),
    { ...limits, files: HOST_FILE_LIMITS },
  );
  const size = Buffer.byteLength(JSON.stringify(submission));
  assert.ok(size > HOST_FILE_LIMITS.count * text.length * 6);
  assert.ok(size <= MINIMUM_HTTP_BYTES);
});

test("backup and restore keep the `files` section", async (t) => {
  const f = await connected(t);
  f.config.files = { accept: [f.ids.b] };
  f.save();
  await f.restart();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hab-files-bak-")));
  chmodSync(root, 0o700);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backupDir = join(root, "bundle");
  createHostBackup({
    configPath: f.configPath,
    outDir: backupDir,
    includeSecrets: true,
    allowRunning: true,
  });
  const prepared = prepareMigrationTarget({
    backupDir,
    stateDir: join(root, "state"),
    configDir: join(root, "etc"),
    auditDir: join(root, "logs"),
  });
  assert.deepEqual(readHostConfig(prepared.config_path).config.files, {
    accept: [f.ids.b],
  });
  assert.equal(access(prepared.config_path)["b@b.hab"], "accept");
});
