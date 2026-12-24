import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { get, request as nodeRequest } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { URL, URLSearchParams } from "node:url";
import { createContext, runInContext } from "node:vm";
import { main as runHabAdmin } from "../scripts/hab-admin.ts";
import { startDashboard } from "../src/admin/server.ts";
import { dashboardTraffic } from "../src/admin/traffic.ts";
import {
  hostAdminConnect,
  hostAdminReceive,
  hostAdminSession,
} from "../src/host/admin.ts";
import { startHost } from "../src/host/start.ts";
import { authorizedDelivery } from "./delivery-fixture.js";
import { fixture } from "./host-service-fixtures.js";
import { limits, message } from "./mcp-http-fixtures.js";

test("dashboard reads live diagnostics through its loopback viewer", async (t) => {
  const f = await fixture(t);
  const host = await startHost(f.configPath);
  t.after(() => host.close());
  f.config.port = Number(new URL(host.url).port);
  f.write("service.local.json", f.config);

  const dashboard = await startDashboard(f.configPath);
  t.after(() => dashboard.close());
  const launchDirectory = dirname(dashboard.launcherPath);
  assert.equal(statSync(launchDirectory).mode & 0o777, 0o700);
  assert.equal(statSync(dashboard.launcherPath).mode & 0o777, 0o600);
  const launcher = readFileSync(dashboard.launcherPath, "utf8");
  const launchUrl = launcher.match(
    /action="(http:\/\/127\.0\.0\.1:\d+\/session)"/,
  );
  const launchProof = launcher.match(
    /name="launch" value="([A-Za-z0-9_-]{43})"/,
  );
  assert.ok(launchUrl, "launcher has a loopback form action");
  assert.ok(launchProof, "launcher has a separate proof");
  const browserUrl = new URL(launchUrl[1]);
  assert.equal(browserUrl.search + browserUrl.hash, "");
  const exchange = (proof, origin = "null") =>
    new Promise((resolve, reject) => {
      const launch = nodeRequest(
        browserUrl,
        {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/x-www-form-urlencoded",
            "sec-fetch-mode": "navigate",
          },
        },
        (response) => {
          response.setEncoding("utf8");
          let body = "";
          response.on("data", (chunk) => (body += chunk));
          response.on("end", () =>
            resolve({
              body,
              headers: response.headers,
              status: response.statusCode,
            }),
          );
        },
      );
      launch.on("error", reject);
      launch.end(new URLSearchParams({ launch: proof }).toString());
    });
  assert.equal(
    (await exchange(launchProof[1], "http://127.0.0.1:1")).status,
    403,
  );
  const opened = await exchange(launchProof[1]);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers["cache-control"], "no-store");
  assert.equal(opened.headers["set-cookie"], undefined);
  assert.match(opened.body, /name="hab-role" content="viewer"/);
  assert.ok(!opened.body.includes(launchProof[1]));
  const sessionCredential = opened.body.match(
    /name="hab-session" content="([A-Za-z0-9_-]{43})"/,
  );
  assert.ok(sessionCredential);
  const bearer = sessionCredential[1];
  assert.equal((await exchange(launchProof[1])).status, 401);

  const request = (path, options) =>
    globalThis.fetch(new URL(path, browserUrl), options);
  const headers = {
    authorization: "Bearer " + bearer,
    origin: browserUrl.origin,
    "sec-fetch-site": "same-origin",
  };
  const main = await request("/");
  assert.equal(main.status, 200);
  assert.equal(main.headers.get("cache-control"), "no-store");
  assert.match(
    main.headers.get("content-security-policy"),
    /frame-ancestors 'none'/,
  );
  const html = await main.text();
  assert.match(html, /エージェントをつなぐ/);
  assert.ok(!html.includes(bearer));
  for (const path of ["/app.js", "/style.css"]) {
    const asset = await request(path);
    assert.equal(asset.status, 200);
    assert.ok(!(await asset.text()).includes(bearer));
  }

  const anonymous = await request("/api/diagnostics");
  assert.equal(anonymous.status, 401);
  assert.deepEqual(await anonymous.json(), { error: "unauthorized" });
  const differentOrigin = await request("/api/diagnostics", {
    headers: { ...headers, origin: "http://127.0.0.1:1" },
  });
  assert.equal(differentOrigin.status, 403);
  const crossSite = await request("/api/diagnostics", {
    headers: { ...headers, "sec-fetch-site": "same-site" },
  });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.headers.get("access-control-allow-origin"), null);
  const wrongHost = await new Promise((resolve, reject) => {
    get(
      new URL("/api/diagnostics", browserUrl),
      { headers: { ...headers, host: "example.invalid" } },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    ).on("error", reject);
  });
  assert.equal(wrongHost, 403);

  const mutation = await request("/api/diagnostics", {
    method: "POST",
    headers,
  });
  assert.equal(mutation.status, 405);
  assert.equal(mutation.headers.get("allow"), "GET");
  assert.equal((await request("/api/mail", { headers })).status, 403);
  const viewerWrite = await request("/api/mail/inbox", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(viewerWrite.status, 403);
  assert.equal(
    (await request("/api/diagnostics?all=true", { headers })).status,
    400,
  );
  assert.equal(
    (await request("/api/diagnosis?address=a&address=b", { headers })).status,
    400,
  );
  assert.equal(
    (await request("/api/diagnosis?address=bad%20address", { headers })).status,
    400,
  );
  assert.equal(
    (await request("/api/diagnosis?address=unknown%40demo.hab", { headers }))
      .status,
    404,
  );

  const empty = await request("/api/diagnostics", { headers });
  assert.deepEqual(await empty.json(), { addresses: [] });

  const now = Date.now();
  const secret = "synthetic-local-credential".repeat(3);
  const connectionId = "dashboard-test-connection-id";
  const session = "private-dashboard-session";
  const address = "reader@demo.hab";
  f.write("credentials.local.json", {
    version: 1,
    credentials: [
      {
        sha256: createHash("sha256").update(secret).digest("hex"),
        principal: {
          issuer: "urn:synthetic:local",
          audience: host.url,
          subject: "synthetic-operator-subject",
          client_id: "synthetic-dashboard-client",
          connection_id: connectionId,
        },
        issued_at: new Date(now - 1000).toISOString(),
        expires_at: new Date(now + 600000).toISOString(),
      },
    ],
  });
  hostAdminConnect(f.configPath, { address, connection_id: connectionId });
  hostAdminReceive(f.configPath, {
    agent_name: "demo",
    mode: "on_request",
    request_id: "dashboard-receive",
  });
  hostAdminSession(f.configPath, {
    address,
    session,
    request_id: "dashboard-session",
  });

  const list = await request("/api/diagnostics", { headers });
  assert.equal(list.status, 200);
  const { addresses } = await list.json();
  const cliList = runHabAdmin(["--config", f.configPath, "doctor"]);
  assert.deepEqual(
    addresses,
    cliList.addresses.map((entry) => ({
      ...entry,
      registry_state: "active",
    })),
  );

  const detail = await request(
    "/api/diagnosis?" + new URLSearchParams({ address }),
    { headers },
  );
  assert.equal(detail.status, 200);
  const json = await detail.text();
  for (const privateValue of [bearer, secret, session, connectionId, host.url])
    assert.ok(!json.includes(privateValue), "detail omits private values");
  const diagnosis = JSON.parse(json);
  const cli = runHabAdmin([
    "--config",
    f.configPath,
    "doctor",
    "--address",
    address,
  ]);
  assert.equal(diagnosis.address, cli.address);
  for (const [key, { evidence, ...check }] of Object.entries(
    diagnosis.checks,
  )) {
    const cliCheck = cli.checks[key];
    assert.deepEqual(check, {
      state: cliCheck.state,
      reason: cliCheck.reason,
      next_action: cliCheck.next_action,
    });
    for (const [field, value] of Object.entries(evidence))
      assert.equal(value, cliCheck.evidence[field]);
  }
  assert.deepEqual(diagnosis.checks.receive.evidence, { mode: "on_request" });
  assert.deepEqual(diagnosis.checks.session.evidence, {});
  assert.equal(cli.checks.session.evidence.session, session);

  const renewedProof = readFileSync(dashboard.launcherPath, "utf8").match(
    /name="launch" value="([A-Za-z0-9_-]{43})"/,
  );
  assert.ok(renewedProof);
  assert.notEqual(renewedProof[1], launchProof[1]);
  const renewed = await exchange(renewedProof[1]);
  assert.equal(renewed.status, 200);
  assert.equal((await request("/api/diagnostics", { headers })).status, 401);
  const renewedSession = renewed.body.match(
    /name="hab-session" content="([A-Za-z0-9_-]{43})"/,
  );
  assert.ok(renewedSession);
  const current = {
    headers: { ...headers, authorization: "Bearer " + renewedSession[1] },
  };
  assert.equal((await request("/api/diagnostics", current)).status, 200);
  const expired = globalThis.performance.now() + 16 * 60_000;
  const clock = t.mock.method(globalThis.performance, "now", () => expired);
  assert.equal((await request("/api/diagnostics", current)).status, 401);
  clock.mock.restore();

  await dashboard.close();
  assert.ok(!existsSync(launchDirectory));
});

const HOUR = 60 * 60_000;
const anyAgent = { authorize: (context) => ({ agent_id: context }) };

async function dashboardSession(t, configPath) {
  const dashboard = await startDashboard(configPath);
  t.after(() => dashboard.close());
  const launcher = readFileSync(dashboard.launcherPath, "utf8");
  const url = new URL(launcher.match(/action="([^"]+)"/)[1]);
  const proof = launcher.match(/name="launch" value="([^"]+)"/)[1];
  const page = await new Promise((resolve, reject) => {
    const launch = nodeRequest(
      url,
      {
        method: "POST",
        headers: {
          origin: "null",
          "content-type": "application/x-www-form-urlencoded",
        },
      },
      (response) => {
        response.setEncoding("utf8");
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve(body));
      },
    );
    launch.on("error", reject);
    launch.end(new URLSearchParams({ launch: proof }).toString());
  });
  const bearer = page.match(/name="hab-session" content="([^"]+)"/)[1];
  return {
    url,
    headers: { authorization: "Bearer " + bearer, origin: url.origin },
  };
}

test("traffic counts accepted messages in 24 UTC hours, once each in any state", async (t) => {
  const f = await fixture(t);
  const now = Date.parse("2026-03-10T12:34:56.000Z");
  const current = Date.parse("2026-03-10T12:00:00.000Z");
  const first = current - 23 * HOUR;
  const starts = Array.from({ length: 24 }, (_, index) =>
    new Date(first + index * HOUR).toISOString(),
  );
  const counts = () =>
    dashboardTraffic(f.configPath, now).buckets.map((b) => b.accepted);

  const missing = dashboardTraffic(f.configPath, now);
  assert.equal(missing.observed_at, new Date(now).toISOString());
  assert.deepEqual(
    missing.buckets,
    starts.map((start) => ({ start, accepted: 0 })),
  );

  const delivery = await authorizedDelivery(t, {
    authorization: anyAgent,
    limits,
    directory: f.config.directory,
  });
  const raw = new DatabaseSync(delivery.options.path);
  t.after(() => raw.close());
  const accept = (index, acceptedAt, state = "pending") => {
    const input = message(index.toString(16).padStart(32, "0"));
    delivery.service.submit("a", input);
    raw
      .prepare(
        "UPDATE delivery_messages SET accepted_at=?,state=? WHERE message_id=?",
      )
      .run(acceptedAt, state, input.message_id);
    return input;
  };
  accept(1, first - 1);
  accept(2, first);
  accept(3, current - 1, "acked");
  accept(4, current, "expired");
  const resent = accept(5, current + 1);
  const expected = new Array(24).fill(0);
  expected[0] = 1;
  expected[22] = 1;
  expected[23] = 2;
  assert.deepEqual(counts(), expected);
  delivery.service.submit("a", resent);
  assert.deepEqual(counts(), expected);
});

test("traffic groups recipients by current address and times only ACKed messages", async (t) => {
  const f = await fixture(t);
  const host = await startHost(f.configPath);
  t.after(() => host.close());
  f.config.port = Number(new URL(host.url).port);
  f.write("service.local.json", f.config);
  const now = Date.now();
  const secret = "synthetic-local-credential".repeat(3);
  const connectionId = "traffic-test-connection-id";
  f.write("credentials.local.json", {
    version: 1,
    credentials: [
      {
        sha256: createHash("sha256").update(secret).digest("hex"),
        principal: {
          issuer: "urn:synthetic:local",
          audience: host.url,
          subject: "synthetic-traffic-subject",
          client_id: "synthetic-traffic-client",
          connection_id: connectionId,
        },
        issued_at: new Date(now - 1000).toISOString(),
        expires_at: new Date(now + 600000).toISOString(),
      },
    ],
  });
  const address = "reader@demo.hab";
  hostAdminConnect(f.configPath, { address, connection_id: connectionId });
  const registry = new DatabaseSync(
    join(f.config.directory, "registry.sqlite"),
    { readOnly: true },
  );
  const { agent_id } = registry
    .prepare("SELECT agent_id FROM hab_agents WHERE address=?")
    .get(address);
  registry.close();
  await host.close();
  // The host keyed its empty store; the synthetic service below needs its own.
  rmSync(join(f.config.directory, "delivery.sqlite"), { force: true });

  const delivery = await authorizedDelivery(t, {
    authorization: anyAgent,
    limits,
    directory: f.config.directory,
  });
  const raw = new DatabaseSync(delivery.options.path);
  t.after(() => raw.close());
  let index = 0;
  const accept = (recipient, age, ackAfter = null) => {
    const input = {
      ...message((++index).toString(16).padStart(32, "0")),
      recipient_id: recipient,
    };
    delivery.service.submit("private-sender", input);
    raw
      .prepare(
        "UPDATE delivery_messages SET accepted_at=?,acked_at=?,state=? WHERE message_id=?",
      )
      .run(
        now - age,
        ackAfter === null ? null : now - age + ackAfter,
        ackAfter === null ? "pending" : "acked",
        input.message_id,
      );
    return input;
  };

  const none = dashboardTraffic(f.configPath, now);
  assert.deepEqual(none.recipients, []);
  assert.deepEqual(none.ack, {
    median_ms: null,
    max_ms: null,
    measured: 0,
    unacked: 0,
  });

  // Older than the window, so neither counted nor timed.
  accept(agent_id, 25 * HOUR, 20 * HOUR);
  accept(agent_id, 3 * HOUR, 1000);
  accept(agent_id, 2 * HOUR, 2000);
  accept("unregistered-one", HOUR, 4000);
  accept("unregistered-two", HOUR, 9000);
  const resent = accept(agent_id, 0);

  const before = dashboardTraffic(f.configPath, now);
  assert.deepEqual(before.recipients, [
    { address, accepted: 3 },
    { address: null, accepted: 2 },
  ]);
  assert.deepEqual(before.ack, {
    median_ms: 3000,
    max_ms: 9000,
    measured: 4,
    unacked: 1,
  });
  delivery.service.submit("private-sender", resent);
  assert.deepEqual(dashboardTraffic(f.configPath, now), before);

  const json = JSON.stringify(before);
  for (const value of [
    agent_id,
    "unregistered-one",
    "private-sender",
    resent.message_id,
    resent.body.parts[0].text,
    secret,
    connectionId,
    "synthetic-traffic-subject",
    "synthetic-traffic-client",
  ])
    assert.ok(!json.includes(value));
});

test("traffic route is guarded, redacted and fails on an unreadable store", async (t) => {
  const f = await fixture(t);
  const delivery = await authorizedDelivery(t, {
    authorization: anyAgent,
    limits,
    directory: f.config.directory,
  });
  const input = {
    ...message("1".padStart(32, "0")),
    recipient_id: "private-recipient",
  };
  delivery.service.submit("private-sender", input);
  const { url, headers } = await dashboardSession(t, f.configPath);
  const request = (path, options) =>
    globalThis.fetch(new URL(path, url), options);

  assert.equal((await request("/api/traffic")).status, 401);
  const otherOrigin = { ...headers, origin: "http://127.0.0.1:1" };
  assert.equal(
    (await request("/api/traffic", { headers: otherOrigin })).status,
    403,
  );
  const post = await request("/api/traffic", { method: "POST", headers });
  assert.equal(post.status, 405);
  assert.equal(
    (await request("/api/traffic?hours=48", { headers })).status,
    400,
  );

  const response = await request("/api/traffic", { headers });
  assert.equal(response.status, 200);
  const json = await response.text();
  const body = JSON.parse(json);
  assert.deepEqual(Object.keys(body), [
    "observed_at",
    "buckets",
    "recipients",
    "ack",
  ]);
  // The recipient is not registered, so its ID is never shown.
  assert.deepEqual(body.recipients, [{ address: null, accepted: 1 }]);
  assert.equal(body.buckets.length, 24);
  for (const bucket of body.buckets)
    assert.deepEqual(Object.keys(bucket), ["start", "accepted"]);
  assert.equal(
    body.buckets.reduce((sum, bucket) => sum + bucket.accepted, 0),
    1,
  );
  for (const value of [
    input.message_id,
    input.body.parts[0].text,
    input.recipient_id,
    "private-sender",
  ])
    assert.ok(!json.includes(value));

  writeFileSync(
    join(f.config.directory, "delivery.sqlite"),
    "not a database".repeat(100),
  );
  const broken = await request("/api/traffic", { headers });
  assert.equal(broken.status, 503);
  assert.deepEqual(await broken.json(), { error: "diagnosis_unavailable" });
});

test("dashboard page shows a failed traffic read instead of zero counts", async () => {
  const nodes = new Map();
  const node = () => ({
    textContent: "",
    value: "",
    hidden: false,
    children: [],
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    addEventListener() {},
    setAttribute() {},
  });
  const byId = (id) => nodes.get(id) ?? nodes.set(id, node()).get(id);
  let failing = false;
  const context = createContext({
    Intl,
    URLSearchParams,
    location: { hash: "" },
    history: { replaceState() {} },
    document: {
      getElementById: byId,
      querySelector: () => ({ content: "a".repeat(43), remove() {} }),
      createElement: node,
      createElementNS: node,
      createDocumentFragment: node,
    },
    fetch: async (path) => {
      const ok = !(failing && path === "/api/traffic");
      return {
        ok,
        status: ok ? 200 : 503,
        json: async () =>
          path === "/api/traffic"
            ? {
                observed_at: "2026-03-10T12:34:56.000Z",
                buckets: [{ start: "2026-03-10T12:00:00.000Z", accepted: 3 }],
              }
            : { addresses: [] },
      };
    },
  });
  runInContext(
    readFileSync(new URL("../src/admin/web/app.js", import.meta.url), "utf8"),
    context,
  );
  await runInContext("refreshAddresses()", context);
  assert.equal(byId("traffic-total").textContent, "合計 3 件");
  assert.equal(byId("traffic-result").hidden, false);
  assert.equal(byId("traffic-ack-median").textContent, "まだありません");
  assert.equal(byId("traffic-ack-max").textContent, "まだありません");

  failing = true;
  await runInContext("refreshAddresses()", context);
  assert.equal(byId("traffic-result").hidden, true);
  assert.equal(byId("traffic-buckets").children.length, 0);
  assert.match(byId("traffic-status").textContent, /読み込めませんでした/);
});

test("recipient picker filters, explains unusable recipients and never sends by itself", async () => {
  const nodes = new Map();
  const node = () => ({
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    children: [],
    listeners: {},
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    addEventListener(type, listener) {
      this.listeners[type] = listener;
    },
    querySelectorAll: () => [],
    setAttribute() {},
  });
  const byId = (id) => nodes.get(id) ?? nodes.set(id, node()).get(id);
  const entry = (address, registry_state = "active") => ({
    address,
    registry_state,
  });
  let addresses = [
    entry("me@demo.hab"),
    entry("alpha@demo.hab"),
    entry("beta@demo.hab"),
    entry("halted@demo.hab", "stopped"),
    entry("new@demo.hab", "waiting_connection"),
    entry("old@demo.hab", "retired"),
  ];
  let listFails = false;
  const writes = [];
  const context = createContext({
    Intl,
    URLSearchParams,
    crypto: globalThis.crypto,
    location: { hash: "" },
    history: { replaceState() {} },
    document: {
      getElementById: byId,
      querySelector: (selector) => ({
        content: selector.includes("role") ? "operator" : "a".repeat(43),
        remove() {},
      }),
      createElement: node,
      createElementNS: node,
      createDocumentFragment: node,
    },
    fetch: async (path, { method }) => {
      if (method !== "GET") writes.push(path);
      const ok = !(listFails && path === "/api/diagnostics");
      const body =
        path === "/api/diagnostics"
          ? { addresses }
          : path === "/api/mail"
            ? { address: "me@demo.hab", operations: [] }
            : path === "/api/traffic"
              ? { observed_at: "2026-03-10T12:34:56.000Z", buckets: [] }
              : {};
      return { ok, status: ok ? 200 : 503, json: async () => body };
    },
  });
  runInContext(
    readFileSync(new URL("../src/admin/web/app.js", import.meta.url), "utf8"),
    context,
  );
  const settle = () => new Promise((resolve) => globalThis.setImmediate(resolve));
  const refresh = () => runInContext("refreshAddresses()", context);
  await refresh();
  await settle();

  const select = byId("mail-to");
  const filter = byId("mail-to-filter");
  const status = byId("mail-to-status");
  const options = () =>
    select.children
      .slice(1)
      .map((option) => [option.textContent, option.disabled]);
  const type = (value) => {
    filter.value = value;
    filter.listeners.input();
  };
  const choose = (value) => {
    select.value = value;
    select.listeners.change();
  };

  assert.deepEqual(options(), [
    ["alpha@demo.hab", false],
    ["beta@demo.hab", false],
    ["halted@demo.hab（停止）", true],
    ["new@demo.hab（接続待ち）", true],
    ["old@demo.hab（廃止）", true],
  ]);

  type(" ALP ");
  assert.deepEqual(options(), [["alpha@demo.hab", false]]);
  assert.equal(status.textContent, "");
  type("nobody");
  assert.deepEqual(options(), []);
  assert.equal(status.textContent, "条件に一致する宛先はありません。");

  type("");
  choose("alpha@demo.hab");
  type("beta");
  assert.equal(select.value, "alpha@demo.hab");
  assert.deepEqual(options(), [
    ["alpha@demo.hab", false],
    ["beta@demo.hab", false],
  ]);

  let prevented = false;
  filter.listeners.keydown({
    key: "Enter",
    preventDefault: () => (prevented = true),
  });
  assert.equal(prevented, true);
  assert.deepEqual(writes, []);

  type("");
  addresses = [entry("alpha@demo.hab", "stopped"), entry("beta@demo.hab")];
  await refresh();
  assert.equal(select.value, "");
  assert.equal(byId("send-message").disabled, true);
  const dropped =
    "alpha@demo.hab は登録状態が「停止」になったため、宛先の選択を外しました。";
  assert.equal(status.textContent, dropped);
  await refresh();
  assert.equal(status.textContent, dropped);

  choose("beta@demo.hab");
  assert.equal(status.textContent, "");
  addresses = [entry("alpha@demo.hab")];
  await refresh();
  assert.equal(select.value, "");
  assert.match(status.textContent, /^beta@demo\.hab は登録一覧からなくなった/);

  choose("alpha@demo.hab");
  listFails = true;
  await refresh();
  assert.equal(select.value, "");
  assert.match(status.textContent, /登録一覧を確認できないため/);
  listFails = false;
  await refresh();
  assert.equal(select.value, "");
  assert.equal(status.textContent, "");
  assert.deepEqual(writes, []);

  choose("alpha@demo.hab");
  byId("mail-text").value = "hello";
  byId("send-form").listeners.submit({ preventDefault() {} });
  await settle();
  assert.deepEqual(writes, ["/api/mail/send"]);
  assert.equal(filter.disabled, true);
  assert.equal(select.disabled, true);
  addresses = [entry("alpha@demo.hab", "stopped")];
  await refresh();
  assert.equal(select.value, "alpha@demo.hab");
});

test("recipient filter has a label in the dashboard page", () => {
  const html = readFileSync(
    new URL("../src/admin/web/index.html", import.meta.url),
    "utf8",
  );
  assert.match(html, /<label for="mail-to-filter">/);
  assert.match(html, /<input\s+id="mail-to-filter"/);
});
