import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  HostBackupError,
  createHostBackup,
  prepareMigrationTarget,
  verifyHostBackup,
} from "../src/host/backup.ts";
import {
  hostAdminConnect,
  hostAdminDisconnect,
  hostAdminRename,
  hostAdminStatus,
} from "../src/host/admin.ts";
import { readHostConfig, readOperatorBearer } from "../src/host/config.ts";
import { startHost } from "../src/host/start.ts";
import { main as backupCliMain } from "../scripts/hab-backup.ts";
import { fixture } from "./host-service-fixtures.js";
import { decode, envelope } from "./mcp-http-fixtures.js";
import { oauthFixture } from "./oauth-fixtures.js";

function makeTempDir(t, prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function allocateFreePort() {
  const srv = createServer();
  await new Promise((resolvePromise, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolvePromise);
  });
  const addr = srv.address();
  await new Promise((resolvePromise) => srv.close(resolvePromise));
  return typeof addr === "object" && addr ? addr.port : 0;
}

async function callMcp(url, token, name, args, extraHeaders = {}) {
  const res = await globalThis.fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-method": "tools/call",
      "mcp-name": name,
      "mcp-protocol-version": "2026-07-28",
      authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    body: JSON.stringify(
      envelope("tools/call", { name, arguments: args }),
    ),
  });
  const body = res.status === 200 ? await decode(res) : await res.text();
  return { status: res.status, body };
}

test("createHostBackup refuses a running host by default, supports --allow-running, and verifies cleanly", async (t) => {
  const f = await fixture(t);
  const host = await startHost(f.configPath);
  t.after(() => host.close());

  const refusedOut = join(makeTempDir(t, "hab-bak-refused-"), "snap");
  assert.throws(
    () =>
      createHostBackup({
        configPath: f.configPath,
        outDir: refusedOut,
      }),
    (err) => err instanceof HostBackupError && err.code === "host_running",
  );

  // Online backup via SQLite VACUUM INTO succeeds while the host is running.
  const onlineOut = join(makeTempDir(t, "hab-bak-online-"), "snap");
  const online = createHostBackup({
    configPath: f.configPath,
    outDir: onlineOut,
    allowRunning: true,
  });
  assert.equal(online.online, true);
  assert.equal(online.includes_secrets, false);
  assert.deepEqual(online.databases, [
    "state/registry.sqlite",
    "state/delivery.sqlite",
  ]);
  assert.equal(existsSync(join(onlineOut, "state/owner.sqlite")), false);

  const verified = verifyHostBackup(onlineOut);
  assert.equal(verified.ok, true);
  assert.equal(verified.online, true);
  assert.equal(verified.includes_secrets, false);
  assert.equal(verified.verified_files, 3); // 2 DBs + volume.local.json

  // Offline backup succeeds after host.close() without allowRunning.
  await host.close();
  const offlineOut = join(makeTempDir(t, "hab-bak-offline-"), "snap");
  const offline = createHostBackup({
    configPath: f.configPath,
    outDir: offlineOut,
  });
  assert.equal(offline.online, false);
  assert.equal(verifyHostBackup(offlineOut).ok, true);
});

test("createHostBackup enforces a cross-database write barrier and refuses torn snapshots when a DB writer is active", async (t) => {
  const f = await fixture(t);
  const host = await startHost(f.configPath);
  t.after(() => host.close());

  // Hold an active write transaction on delivery.sqlite so the cross-DB barrier cannot complete.
  const writer = new DatabaseSync(join(f.config.directory, "delivery.sqlite"), {
    timeout: 5000,
  });
  writer.exec("BEGIN IMMEDIATE");
  t.after(() => {
    try {
      writer.exec("ROLLBACK");
    } catch {
      // Already rolled back in test body.
    }
    writer.close();
  });

  const blockedOut = join(makeTempDir(t, "hab-bak-barrier-"), "snap");
  assert.throws(
    () =>
      createHostBackup({
        configPath: f.configPath,
        outDir: blockedOut,
        allowRunning: true,
        lockTimeoutMs: 50,
      }),
    (err) =>
      err instanceof HostBackupError &&
      err.code === "snapshot_barrier_busy" &&
      err.detail === "delivery.sqlite",
  );
  // Failing to acquire the cross-DB barrier must leave no partial output directory behind.
  assert.equal(existsSync(blockedOut), false);

  // Releasing the writer lets the coordinated online snapshot succeed immediately.
  writer.exec("ROLLBACK");
  const ok = createHostBackup({
    configPath: f.configPath,
    outDir: blockedOut,
    allowRunning: true,
    lockTimeoutMs: 1000,
  });
  assert.equal(ok.online, true);
  assert.equal(verifyHostBackup(blockedOut).ok, true);
});

test("verifyHostBackup rejects checksum tamper, extra files, permissive modes, and corrupted SQLite DBs", async (t) => {
  const f = await fixture(t);
  const host = await startHost(f.configPath);
  await host.close();

  const makeSnap = () => {
    const out = join(makeTempDir(t, "hab-bak-verify-"), "snap");
    createHostBackup({
      configPath: f.configPath,
      outDir: out,
      includeSecrets: true,
    });
    return out;
  };

  // 1. Checksum mismatch
  const tampered = makeSnap();
  const volPath = join(tampered, "state/volume.local.json");
  const original = readFileSync(volPath, "utf8");
  writeFileSync(volPath, original.replace(/\d/, "9"), { mode: 0o600 });
  assert.throws(
    () => verifyHostBackup(tampered),
    (err) =>
      err instanceof HostBackupError &&
      err.code === "backup_checksum_mismatch" &&
      err.detail === "state/volume.local.json",
  );

  // 2. Untracked extra file
  const extra = makeSnap();
  writeFileSync(join(extra, "stray.txt"), "oops", { mode: 0o600 });
  assert.throws(
    () => verifyHostBackup(extra),
    (err) =>
      err instanceof HostBackupError &&
      err.code === "backup_file_set_mismatch",
  );

  // 3. Permissive file mode
  const loose = makeSnap();
  chmodSync(join(loose, "state/volume.local.json"), 0o644);
  assert.throws(
    () => verifyHostBackup(loose),
    (err) =>
      err instanceof HostBackupError &&
      err.code === "backup_permissions_unsafe",
  );

  // 4. Corrupted SQLite database (with manifest hash updated to match so integrity_check triggers)
  const corrupt = makeSnap();
  const dbPath = join(corrupt, "state/delivery.sqlite");
  const junk = Buffer.from("not-a-valid-sqlite-database");
  writeFileSync(dbPath, junk, { mode: 0o600 });
  const manifestPath = join(corrupt, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const dbEntry = manifest.files.find(
    (entry) => entry.path === "state/delivery.sqlite",
  );
  dbEntry.bytes = junk.byteLength;
  dbEntry.sha256 = createHash("sha256").update(junk).digest("hex");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  assert.throws(
    () => verifyHostBackup(corrupt),
    (err) =>
      err instanceof HostBackupError &&
      err.code === "sqlite_integrity_failed" &&
      err.detail === "state/delivery.sqlite",
  );
});

test("prepareMigrationTarget migrates state, secrets, doorbells, and messages to a new host cleanly", async (t) => {
  const f = await fixture(t);
  const oauth = await oauthFixture(true);
  const oauthPath = f.write("oauth.local.json", oauth.getConfig());

  const loopbackSecret = `whsec_${randomBytes(32).toString("base64")}`;
  const httpsSecret = `whsec_${randomBytes(32).toString("base64")}`;
  const regHttpsSecret = `whsec_${randomBytes(32).toString("base64")}`;
  const loopbackSecretPath = join(f.dir, "doorbell-local.secret");
  const httpsSecretPath = join(f.dir, "doorbell-cloud.secret");
  const regHttpsSecretPath = join(f.dir, "doorbell-grok-registry.secret");
  writeFileSync(loopbackSecretPath, `${loopbackSecret}\n`, { mode: 0o600 });
  writeFileSync(httpsSecretPath, `${httpsSecret}\n`, { mode: 0o600 });
  writeFileSync(regHttpsSecretPath, `${regHttpsSecret}\n`, { mode: 0o600 });

  const pingBearer = "c".repeat(64);
  const mailboxBearer = "d".repeat(64);
  const pingBearerPath = f.write("operator-ping.local.json", {
    version: 1,
    bearer: pingBearer,
  });
  const mailboxBearerPath = f.write("operator-mailbox.local.json", {
    version: 1,
    bearer: mailboxBearer,
  });

  const aliceToken = "a".repeat(64);
  const bobToken = "b".repeat(64);
  const now = Date.now();
  const loopbackPort = await allocateFreePort();
  const loopbackUrl = `http://127.0.0.1:${loopbackPort}/mcp`;
  f.config.port = loopbackPort;
  writeFileSync(f.configPath, JSON.stringify(f.config), { mode: 0o600 });

  const makeCred = (token, connectionId) => ({
    sha256: createHash("sha256").update(token).digest("hex"),
    principal: {
      issuer: "urn:synthetic:local",
      audience: loopbackUrl,
      subject: "synthetic-owner",
      client_id: "synthetic-client",
      connection_id: connectionId,
    },
    issued_at: new Date(now).toISOString(),
    expires_at: new Date(now + 900_000).toISOString(),
  });

  // Write credentials before enrolling via hostAdminConnect.
  f.write("credentials.local.json", {
    version: 1,
    credentials: [
      makeCred(aliceToken, "conn-alice"),
      makeCred(bobToken, "conn-bob"),
    ],
  });

  // Initialize registry & delivery stores before registering addresses and doorbells.
  const initHost = await startHost(f.configPath);
  await initHost.close();

  // Enroll alice and bob on the source host.
  hostAdminConnect(f.configPath, {
    address: "alice@dots.hab",
    connection_id: "conn-alice",
  });
  hostAdminConnect(f.configPath, {
    address: "bob@hermes.hab",
    connection_id: "conn-bob",
  });

  // Enable OAuth ingress + events + two config doorbells + operator_mail bearers.
  f.config.ingress = {
    port: 0,
    resource_url: oauth.getConfig().resource,
    oauth_file: oauthPath,
    allowed_origins: [new URL(oauth.getConfig().resource).origin],
    events: {
      doorbells: [
        {
          address: "bob@hermes.hab",
          url: "http://127.0.0.1:18799/wake",
          secret_file: loopbackSecretPath,
        },
        {
          address: "alice@dots.hab",
          url: "https://webhooks.example.net/hab/alice",
          secret_file: httpsSecretPath,
        },
      ],
    },
  };
  f.config.operator_mail = {
    ping: {
      address: "ping@operator.hab",
      agent_id: "operator-ping-agent",
      bearer_file: pingBearerPath,
    },
    mailbox: {
      address: "inbox@operator.hab",
      agent_id: "operator-mailbox-agent",
      bearer_file: mailboxBearerPath,
    },
  };
  writeFileSync(f.configPath, JSON.stringify(f.config), { mode: 0o600 });

  // Start source host and send a message from alice to bob.
  const srcHost = await startHost(f.configPath);
  let sentMessageId;
  try {
    const sent = await callMcp(srcHost.url, aliceToken, "hab_send", {
      to: "bob@hermes.hab",
      text: "hello from mac mini before cloud migration",
    });
    assert.equal(sent.status, 200);
    assert.ok(!sent.body.result?.isError);
    sentMessageId = sent.body.result.structuredContent.message_id;
    assert.ok(sentMessageId);
  } finally {
    await srcHost.close();
  }

  // Seed both a loopback and an HTTPS registry doorbell in events.sqlite.
  const eventsDb = new DatabaseSync(join(f.config.directory, "events.sqlite"));
  try {
    const insert = eventsDb.prepare(
      `INSERT INTO hab_event_doorbells (agent_id, url, secret_file, added_at)
       VALUES (?, ?, ?, ?)`,
    );
    insert.run(
      "agent-review-check",
      "http://127.0.0.1:19999/wake",
      loopbackSecretPath,
      Date.now(),
    );
    insert.run(
      "agent-grok-registry",
      "https://api.x.ai/routines/grok-hook",
      regHttpsSecretPath,
      Date.now(),
    );
  } finally {
    eventsDb.close();
  }

  // Create full migration backup with secrets.
  const backupDir = join(makeTempDir(t, "hab-mig-bundle-"), "bundle");
  const created = createHostBackup({
    configPath: f.configPath,
    outDir: backupDir,
    includeSecrets: true,
  });
  assert.equal(created.includes_secrets, true);
  assert.ok(created.databases.includes("state/events.sqlite"));

  // Prepare cloud migration target in fresh directories.
  const targetRoot = makeTempDir(t, "hab-mig-target-");
  const stateDir = join(targetRoot, "state");
  const configDir = join(targetRoot, "etc");
  const auditDir = join(targetRoot, "logs");
  const cloudResourceUrl = "https://cloud.example.com/hab/mcp";

  const prepared = prepareMigrationTarget({
    backupDir,
    stateDir,
    configDir,
    auditDir,
    port: loopbackPort,
    ingressPort: 0,
    resourceUrl: cloudResourceUrl,
  });

  assert.equal(prepared.expected_device, lstatSync(stateDir).dev);
  assert.equal(prepared.resource_url, cloudResourceUrl);
  assert.deepEqual(prepared.dropped_loopback_doorbells, ["bob@hermes.hab"]);
  assert.deepEqual(prepared.restored_registry_doorbells, [
    "agent-grok-registry",
  ]);
  assert.deepEqual(prepared.registry_doorbells_to_review, [
    {
      agent_id: "agent-review-check",
      host: "127.0.0.1:19999",
      loopback: true,
    },
  ]);

  // Verify the HTTPS registry doorbell secret was restored and its path rewritten in target events.sqlite.
  const migratedEventsDb = new DatabaseSync(join(stateDir, "events.sqlite"), {
    readOnly: true,
  });
  try {
    const grokRow = migratedEventsDb
      .prepare(
        "SELECT secret_file FROM hab_event_doorbells WHERE agent_id = ?",
      )
      .get("agent-grok-registry");
    assert.ok(grokRow.secret_file.startsWith(join(configDir, "registry-doorbells")));
    assert.equal(readFileSync(grokRow.secret_file, "utf8").trim(), regHttpsSecret);
  } finally {
    migratedEventsDb.close();
  }

  const targetService = JSON.parse(readFileSync(prepared.config_path, "utf8"));
  // Verify restored operator_mail bearers preserve the `.local.json` suffix and pass readOperatorBearer.
  assert.ok(targetService.operator_mail.ping.bearer_file.endsWith(".local.json"));
  assert.ok(
    targetService.operator_mail.mailbox.bearer_file.endsWith(".local.json"),
  );
  assert.equal(
    readOperatorBearer(targetService.operator_mail.ping.bearer_file),
    pingBearer,
  );
  assert.equal(
    readOperatorBearer(targetService.operator_mail.mailbox.bearer_file),
    mailboxBearer,
  );
  assert.equal(targetService.ingress.resource_url, cloudResourceUrl);
  assert.deepEqual(targetService.ingress.allowed_origins, [
    "https://cloud.example.com",
  ]);
  assert.equal(targetService.ingress.events.doorbells.length, 1);
  assert.equal(
    targetService.ingress.events.doorbells[0].address,
    "alice@dots.hab",
  );
  assert.ok(existsSync(targetService.ingress.events.doorbells[0].secret_file));

  const targetOAuth = JSON.parse(
    readFileSync(targetService.ingress.oauth_file, "utf8"),
  );
  assert.equal(targetOAuth.resource, cloudResourceUrl);

  // Boot the migrated host and confirm the pending message and OAuth metadata survived!
  const migratedHost = await startHost(prepared.config_path);
  try {
    const inbox = await callMcp(migratedHost.url, bobToken, "hab_inbox", {});
    assert.equal(inbox.status, 200);
    assert.ok(!inbox.body.result?.isError);
    const messages = inbox.body.result.structuredContent.messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].message_id, sentMessageId);
    assert.equal(
      messages[0].text,
      "hello from mac mini before cloud migration",
    );

    // Confirm OAuth Protected Resource Metadata advertises the new cloud resource_url
    // when proxied with the public Host header (matching Caddy's behavior).
    const metaResp = await new Promise((resolvePromise, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: migratedHost.ingress_port,
          path: "/.well-known/oauth-protected-resource/hab/mcp",
          method: "GET",
          headers: { Host: "cloud.example.com" },
        },
        (res) => {
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () =>
            resolvePromise({ status: res.statusCode, body: data }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(metaResp.status, 200);
    const meta = JSON.parse(metaResp.body);
    assert.equal(meta.resource, cloudResourceUrl);
  } finally {
    await migratedHost.close();
  }
});

function registryVersion(directory) {
  const db = new DatabaseSync(join(directory, "registry.sqlite"), {
    readOnly: true,
  });
  try {
    return db.prepare("SELECT version FROM hab_registry_meta WHERE id=1").get()
      .version;
  } finally {
    db.close();
  }
}

const agentIds = (configPath) =>
  Object.fromEntries(
    hostAdminStatus(configPath).addresses.map((entry) => [
      entry.address,
      entry.agent_id,
    ]),
  );

for (const rename of [false, true]) {
  const version = rename ? 3 : 2;
  test(`a stopped-host backup restores Registry v${version} with its read state, agent IDs, and revocations`, async (t) => {
    const f = await fixture(t);
    const port = await allocateFreePort();
    const url = `http://127.0.0.1:${port}/mcp`;
    f.config.port = port;
    if (rename) f.config.registry.agent_rename = true;
    writeFileSync(f.configPath, JSON.stringify(f.config), { mode: 0o600 });

    const tokens = {
      alice: "a".repeat(64),
      bob: "b".repeat(64),
      carol: "c".repeat(64),
      mallory: "d".repeat(64),
    };
    const now = Date.now();
    f.write("credentials.local.json", {
      version: 1,
      credentials: Object.entries(tokens).map(([name, token]) => ({
        sha256: createHash("sha256").update(token).digest("hex"),
        principal: {
          issuer: "urn:synthetic:local",
          audience: url,
          subject: "synthetic-owner",
          client_id: "synthetic-client",
          connection_id: `conn-${name}`,
        },
        issued_at: new Date(now).toISOString(),
        expires_at: new Date(now + 900_000).toISOString(),
      })),
    });

    const initHost = await startHost(f.configPath);
    await initHost.close();
    for (const [name, address] of [
      ["alice", "alice@dots.hab"],
      ["bob", "bob@hermes.hab"],
      ["carol", "carol@dots.hab"],
    ])
      hostAdminConnect(f.configPath, {
        address,
        connection_id: `conn-${name}`,
      });

    const call = async (host, name, tool, args) => {
      const res = await callMcp(host.url, tokens[name], tool, args);
      assert.equal(res.status, 200);
      assert.ok(!res.body.result?.isError, JSON.stringify(res.body));
      return res.body.result.structuredContent;
    };

    let ackedId;
    let unreadId;
    const srcHost = await startHost(f.configPath);
    try {
      ackedId = (
        await call(srcHost, "alice", "hab_send", {
          to: "bob@hermes.hab",
          text: "read before backup",
        })
      ).message_id;
      const read = await call(srcHost, "bob", "hab_inbox", {});
      assert.deepEqual(
        read.messages.map((message) => message.message_id),
        [ackedId],
      );
      unreadId = (
        await call(srcHost, "alice", "hab_send", {
          to: "bob@hermes.hab",
          text: "unread at backup",
        })
      ).message_id;
      // The token works until the disconnect, so its refusal later is the revocation.
      await call(srcHost, "carol", "hab_inbox", {});
      hostAdminDisconnect(f.configPath, "carol@dots.hab");
    } finally {
      await srcHost.close();
    }

    let bobAddress = "bob@hermes.hab";
    if (rename) {
      const bob = hostAdminStatus(f.configPath).addresses.find(
        (entry) => entry.address === bobAddress,
      );
      bobAddress = hostAdminRename(f.configPath, {
        request_id: "rename-bob",
        agent_id: bob.agent_id,
        expected_epoch: bob.epoch,
        expected_address: bob.address,
        bot_name: "robert",
      }).agent.address;
      assert.equal(bobAddress, "robert@hermes.hab");
    }

    const sourceIds = agentIds(f.configPath);
    assert.deepEqual(
      Object.keys(sourceIds).sort(),
      ["alice@dots.hab", bobAddress, "carol@dots.hab"].sort(),
    );
    assert.equal(registryVersion(f.config.directory), version);

    const backupDir = join(makeTempDir(t, "hab-restore-bundle-"), "bundle");
    createHostBackup({
      configPath: f.configPath,
      outDir: backupDir,
      includeSecrets: true,
    });
    assert.equal(verifyHostBackup(backupDir).ok, true);

    const targetRoot = makeTempDir(t, "hab-restore-target-");
    const stateDir = join(targetRoot, "state");
    const prepared = prepareMigrationTarget({
      backupDir,
      stateDir,
      configDir: join(targetRoot, "etc"),
      auditDir: join(targetRoot, "logs"),
      port,
    });

    const restored = await startHost(prepared.config_path);
    try {
      assert.equal(registryVersion(stateDir), version);
      assert.deepEqual(agentIds(prepared.config_path), sourceIds);

      const acked = await call(restored, "alice", "hab_status", {
        message_id: ackedId,
      });
      assert.equal(acked.state, "acked");

      const first = await call(restored, "bob", "hab_inbox", {});
      assert.deepEqual(
        first.messages.map((message) => [
          message.message_id,
          message.text,
          message.new,
        ]),
        [[unreadId, "unread at backup", true]],
      );
      const second = await call(restored, "bob", "hab_inbox", {});
      assert.deepEqual(second.messages, []);

      const refused = await callMcp(
        restored.url,
        tokens.carol,
        "hab_inbox",
        {},
      );
      assert.equal(refused.body.result.isError, true);
      assert.equal(refused.body.result.structuredContent.error, "forbidden");
      assert.equal(refused.body.result.structuredContent.messages, undefined);

      if (rename) {
        const { message_id } = await call(restored, "alice", "hab_send", {
          to: bobAddress,
          text: "sent to the new name after restore",
        });
        const inbox = await call(restored, "bob", "hab_inbox", {});
        assert.deepEqual(
          inbox.messages.map((message) => message.message_id),
          [message_id],
        );
        assert.throws(
          () =>
            hostAdminConnect(prepared.config_path, {
              address: "bob@hermes.hab",
              connection_id: "conn-mallory",
            }),
          { code: "registry_name_reserved" },
        );
        assert.deepEqual(agentIds(prepared.config_path), sourceIds);
      }
    } finally {
      await restored.close();
    }
  });
}

const groupMembers = (configPath) => {
  const { addresses } = hostAdminStatus(configPath);
  return Object.fromEntries(
    addresses.map(({ address, group_id }) => [
      address,
      addresses
        .filter((entry) => entry.group_id === group_id)
        .map((entry) => `${entry.address}=${entry.agent_id}`)
        .sort(),
    ]),
  );
};

test("a stopped-host backup restores groups that share several addresses", async (t) => {
  const f = await fixture(t);
  const port = await allocateFreePort();
  const url = `http://127.0.0.1:${port}/mcp`;
  f.config.port = port;
  writeFileSync(f.configPath, JSON.stringify(f.config), { mode: 0o600 });

  const tokens = {
    shared: "a".repeat(64),
    lab: "b".repeat(64),
    retired: "c".repeat(64),
  };
  const now = Date.now();
  f.write("credentials.local.json", {
    version: 1,
    credentials: Object.entries(tokens).map(([name, token]) => ({
      sha256: createHash("sha256").update(token).digest("hex"),
      principal: {
        issuer: "urn:synthetic:local",
        audience: url,
        subject: "synthetic-owner",
        client_id: "synthetic-client",
        connection_id: `conn-${name}`,
      },
      issued_at: new Date(now).toISOString(),
      expires_at: new Date(now + 900_000).toISOString(),
    })),
  });

  const research = "research@grok-bot.hab";
  const calendar = "calendar@grok-bot.hab";
  const lab = "lab@hermes.hab";
  const draft = "draft@dots.hab";
  const notes = "notes@dots.hab";
  const initHost = await startHost(f.configPath);
  await initHost.close();
  for (const [name, address] of [
    ["shared", research],
    ["shared", calendar],
    ["lab", lab],
    ["retired", draft],
    ["retired", notes],
  ])
    hostAdminConnect(f.configPath, {
      address,
      connection_id: `conn-${name}`,
    });

  const send = (host, name, tool, args, as) =>
    callMcp(host.url, tokens[name], tool, { ...args, as_address: as });
  const call = async (...request) => {
    const res = await send(...request);
    assert.equal(res.status, 200);
    assert.ok(!res.body.result?.isError, JSON.stringify(res.body));
    return res.body.result.structuredContent;
  };
  const refused = async (...request) => {
    const res = await send(...request);
    assert.equal(res.body.result?.isError, true, JSON.stringify(res.body));
    assert.equal(res.body.result.structuredContent.error, "forbidden");
    assert.equal(res.body.result.structuredContent.messages, undefined);
  };
  const mail = async (host, to, text) =>
    (await call(host, "lab", "hab_send", { to, text }, lab)).message_id;
  const inboxIds = async (host, as) =>
    (await call(host, "shared", "hab_inbox", {}, as)).messages.map(
      (message) => message.message_id,
    );

  const read = {};
  const unread = {};
  const srcHost = await startHost(f.configPath);
  try {
    for (const address of [research, calendar]) {
      read[address] = await mail(srcHost, address, `read by ${address}`);
      assert.deepEqual(await inboxIds(srcHost, address), [read[address]]);
      unread[address] = await mail(srcHost, address, `unread for ${address}`);
    }
    // Both addresses work until the disconnect, so their refusal later is the revocation.
    for (const address of [draft, notes])
      await call(srcHost, "retired", "hab_inbox", {}, address);
    assert.deepEqual(
      hostAdminDisconnect(f.configPath, draft).affected_addresses.sort(),
      [draft, notes],
    );
  } finally {
    await srcHost.close();
  }

  const sourceGroups = groupMembers(f.configPath);
  assert.deepEqual(
    Object.entries(sourceGroups).map(([address, members]) => [
      address,
      members.map((member) => member.split("=")[0]),
    ]).sort(),
    [
      [calendar, [calendar, research]],
      [draft, [draft, notes]],
      [lab, [lab]],
      [notes, [draft, notes]],
      [research, [calendar, research]],
    ],
  );

  const backupDir = join(makeTempDir(t, "hab-group-bundle-"), "bundle");
  createHostBackup({
    configPath: f.configPath,
    outDir: backupDir,
    includeSecrets: true,
  });
  const targetRoot = makeTempDir(t, "hab-group-target-");
  const prepared = prepareMigrationTarget({
    backupDir,
    stateDir: join(targetRoot, "state"),
    configDir: join(targetRoot, "etc"),
    auditDir: join(targetRoot, "logs"),
    port,
  });

  const restored = await startHost(prepared.config_path);
  try {
    assert.deepEqual(groupMembers(prepared.config_path), sourceGroups);

    for (const address of [research, calendar]) {
      const { state } = await call(
        restored,
        "lab",
        "hab_status",
        { message_id: read[address] },
        lab,
      );
      assert.equal(state, "acked");
      await refused(restored, "lab", "hab_inbox", {}, address);
    }
    for (const address of [research, calendar])
      assert.deepEqual(await inboxIds(restored, address), [unread[address]]);

    for (const address of [draft, notes])
      await refused(restored, "retired", "hab_inbox", {}, address);

    const { message_id } = await call(
      restored,
      "shared",
      "hab_send",
      { to: lab, text: "sent as calendar after restore" },
      calendar,
    );
    const inbox = await call(restored, "lab", "hab_inbox", {}, lab);
    assert.deepEqual(
      inbox.messages.map((message) => [message.message_id, message.from]),
      [[message_id, calendar]],
    );
  } finally {
    await restored.close();
  }
});

test("prepareMigrationTarget refuses missing secrets, non-empty targets, and non-HTTPS resource_url", async (t) => {
  const f = await fixture(t);
  const host = await startHost(f.configPath);
  await host.close();

  const noSecretsDir = join(makeTempDir(t, "hab-bak-nosec-"), "snap");
  createHostBackup({ configPath: f.configPath, outDir: noSecretsDir });

  const targetA = makeTempDir(t, "hab-mig-fail-a-");
  assert.throws(
    () =>
      prepareMigrationTarget({
        backupDir: noSecretsDir,
        stateDir: join(targetA, "state"),
        configDir: join(targetA, "etc"),
        auditDir: join(targetA, "logs"),
      }),
    (err) =>
      err instanceof HostBackupError && err.code === "backup_missing_secrets",
  );

  const oauth = await oauthFixture(true);
  const oauthPath = f.write("oauth.local.json", oauth.getConfig());
  f.config.ingress = {
    port: 0,
    resource_url: oauth.getConfig().resource,
    oauth_file: oauthPath,
    allowed_origins: [new URL(oauth.getConfig().resource).origin],
  };
  writeFileSync(f.configPath, JSON.stringify(f.config), { mode: 0o600 });

  const withSecretsDir = join(makeTempDir(t, "hab-bak-sec-"), "snap");
  createHostBackup({
    configPath: f.configPath,
    outDir: withSecretsDir,
    includeSecrets: true,
  });

  // Non-empty target state directory
  const targetB = makeTempDir(t, "hab-mig-fail-b-");
  const busyState = join(targetB, "state");
  mkdirSync(busyState, { mode: 0o700 });
  writeFileSync(join(busyState, "existing"), "x", { mode: 0o600 });
  assert.throws(
    () =>
      prepareMigrationTarget({
        backupDir: withSecretsDir,
        stateDir: busyState,
        configDir: join(targetB, "etc"),
        auditDir: join(targetB, "logs"),
      }),
    (err) => err instanceof HostBackupError && err.code === "target_not_empty",
  );

  // Non-HTTPS resource_url
  const targetC = makeTempDir(t, "hab-mig-fail-c-");
  assert.throws(
    () =>
      prepareMigrationTarget({
        backupDir: withSecretsDir,
        stateDir: join(targetC, "state"),
        configDir: join(targetC, "etc"),
        auditDir: join(targetC, "logs"),
        resourceUrl: "http://insecure.example.com/hab/mcp",
      }),
    (err) =>
      err instanceof HostBackupError && err.code === "invalid_resource_url",
  );
});

test("hab-backup CLI returns JSON summaries without leaking secrets and uses expected exit codes", async (t) => {
  const f = await fixture(t);
  const host = await startHost(f.configPath);
  await host.close();

  const runCli = (args) => {
    const lines = [];
    const code = backupCliMain(args, (line) => lines.push(line));
    return { code, output: lines.join("\n") };
  };

  assert.equal(runCli([]).code, 2);
  assert.equal(runCli(["unknown"]).code, 2);

  const outDir = join(makeTempDir(t, "hab-cli-bak-"), "snap");
  const created = runCli([
    "create",
    "--config",
    f.configPath,
    "--out",
    outDir,
    "--include-secrets",
  ]);
  assert.equal(created.code, 0);
  // Secrets from keys.local.json must never appear in CLI output.
  assert.equal(created.output.includes("11".repeat(32)), false);
  assert.equal(created.output.includes("22".repeat(32)), false);

  const verified = runCli(["verify", "--dir", outDir]);
  assert.equal(verified.code, 0);
  assert.equal(JSON.parse(verified.output).ok, true);

  const targetRoot = makeTempDir(t, "hab-cli-mig-");
  const prepared = runCli([
    "prepare-target",
    "--dir",
    outDir,
    "--state-dir",
    join(targetRoot, "state"),
    "--config-dir",
    join(targetRoot, "etc"),
    "--audit-dir",
    join(targetRoot, "logs"),
    "--port",
    "0",
  ]);
  assert.equal(prepared.code, 0);
  assert.equal(prepared.output.includes("11".repeat(32)), false);

  const badVerify = runCli(["verify", "--dir", join(targetRoot, "missing")]);
  assert.equal(badVerify.code, 1);
  assert.ok(JSON.parse(badVerify.output).error);
});

test("config/host-cloud.example.json satisfies readHostConfig when paired with private files", async (t) => {
  const root = makeTempDir(t, "hab-cloud-template-");
  const stateDir = join(root, "state");
  const etcDir = join(root, "etc");
  const logDir = join(root, "logs");
  for (const dir of [stateDir, etcDir, logDir]) mkdirSync(dir, { mode: 0o700 });

  const oauth = await oauthFixture(true);
  const template = JSON.parse(
    readFileSync(resolve("config/host-cloud.example.json"), "utf8"),
  );
  const volumeFile = join(stateDir, "volume.local.json");
  const keysFile = join(etcDir, "keys.local.json");
  const credsFile = join(etcDir, "individuals.local.json");
  const oauthFile = join(etcDir, "oauth.local.json");

  writeFileSync(
    volumeFile,
    JSON.stringify({ version: 1, volume_id: template.delivery.volume.expected_id }),
    { mode: 0o600 },
  );
  writeFileSync(
    keysFile,
    JSON.stringify({
      version: 1,
      registry_fingerprint_key: "11".repeat(32),
      delivery_fingerprint_key: "22".repeat(32),
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    credsFile,
    JSON.stringify({ version: 1, credentials: [] }),
    { mode: 0o600 },
  );
  writeFileSync(
    oauthFile,
    JSON.stringify({
      ...oauth.getConfig(),
      resource: template.ingress.resource_url,
    }),
    { mode: 0o600 },
  );

  template.directory = stateDir;
  template.audit_directory = logDir;
  template.keys_file = keysFile;
  template.credentials_file = credsFile;
  template.ingress.oauth_file = oauthFile;
  template.delivery.volume.identity_file = volumeFile;
  template.delivery.volume.expected_device = lstatSync(stateDir).dev;

  const configPath = join(etcDir, "service.local.json");
  writeFileSync(configPath, JSON.stringify(template), { mode: 0o600 });

  const parsed = readHostConfig(configPath);
  assert.equal(parsed.config.http.max_active_requests, 16);
  assert.equal(parsed.config.http.max_wait_ms, 25000);
  assert.equal(
    parsed.config.ingress?.resource_url,
    "https://hab.example.com/hab/mcp",
  );
});
