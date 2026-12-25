// A real loopback host behind the agent MCP, shared by the file send and receive tests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { hostAdminConnect } from "../src/host/admin.ts";
import { readHostConfig } from "../src/host/config.ts";
import { createSqliteDelivery } from "../src/host/delivery.ts";
import { LocalBearerAuthority } from "../src/host/local-auth.ts";
import { startHostServer } from "../src/host/server.ts";
import { LocalAudit } from "../src/local-audit.ts";
import { fixture } from "./host-service-fixtures.js";
import { decode, envelope } from "./mcp-http-fixtures.js";

const MINIMUM_HTTP_BYTES = 4 * 256 * 1024 * 6 + 32768;
const tokens = { a: "a".repeat(64), b: "b".repeat(64), c: "c".repeat(64) };
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** Three connected addresses behind a real loopback host with a real audit file. */
export async function setup(t, { files = true, accept = ["b"] } = {}) {
  const f = await fixture(t);
  f.config.http.max_request_bytes = MINIMUM_HTTP_BYTES;
  f.config.http.max_response_bytes = MINIMUM_HTTP_BYTES;
  const save = () => f.write("service.local.json", f.config);
  save();
  let running;
  let service;
  let auth;
  const start = async () => {
    const { config, readCredentials, ...keys } = readHostConfig(f.configPath);
    auth = new LocalBearerAuthority(readCredentials);
    const factory = createSqliteDelivery(
      config.delivery,
      keys.delivery_fingerprint_key,
      config.files,
    );
    running = await startHostServer({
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
      audit: new LocalAudit(config.audit_directory, config.audit_max_bytes),
      delivery: async (dependencies) => {
        const opened = await factory(dependencies);
        service = opened.service;
        return opened;
      },
    });
  };
  await start();
  t.after(() => running.close());
  f.config.port = Number(new URL(running.url).port);
  save();
  const now = Date.now();
  f.write("credentials.local.json", {
    version: 1,
    credentials: Object.entries(tokens).map(([name, token]) => ({
      sha256: sha256(token),
      principal: {
        issuer: "urn:synthetic:local",
        audience: running.url,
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
  if (files) {
    f.config.files = { accept: accept.map((name) => ids[name]) };
    save();
    await running.close();
    await start();
  }
  const rpc = async (who, method, params, url = running.url) => {
    const response = await globalThis.fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tokens[who]}`,
        "mcp-method": method,
        "mcp-protocol-version": "2026-07-28",
        ...(method === "tools/call" ? { "mcp-name": params.name } : {}),
        ...(method === "resources/read" ? { "mcp-name": params.uri } : {}),
      },
      body: JSON.stringify(envelope(method, params)),
    });
    assert.equal(response.status, 200);
    return (await decode(response)).result;
  };
  const call = (who, name, args = {}, url) =>
    rpc(who, "tools/call", { name, arguments: args }, url);
  const submit = async (name, input) =>
    service.submit(
      await auth.verify({
        authorization: `Bearer ${tokens[name]}`,
        resource: running.url,
        signal: new AbortController().signal,
      }),
      structuredClone(input),
    );
  return {
    ...f,
    ids,
    call,
    submit,
    tools: async () => (await rpc("b", "tools/list", {})).tools,
    page: async (uri) =>
      (await rpc("b", "resources/read", { uri })).contents[0].text,
    deliveryUrl: () => running.delivery_url,
  };
}
