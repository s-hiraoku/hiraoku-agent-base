import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HabHttpGateway } from "../src/hab/http.ts";
import { InboxArrivals } from "../src/hab/inbox-wait.ts";
import { HAB_AGENT_INSTRUCTIONS } from "../src/hab/agent-tools.ts";
import {
  HabNotifierClient,
  JsonlScreen,
  ReceiptNotifier,
  SQLiteNotices,
} from "../src/agent-notify/index.ts";
import { fixture } from "./hab-registry-fixtures.js";
import { policy, request, decode } from "./mcp-http-fixtures.js";

// hab_inbox / hab_peek waits (ADR-028, ADR-039): with wait_secs and no new mail, the host
// holds the call until mail for that agent is accepted or the granted time is up, then reads.
async function setup(t, patch = {}) {
  const f = await fixture(t);
  const a = f.enroll("a"),
    b = f.enroll("b");
  const audit = { record() {}, note() {} };
  const agent = new HabHttpGateway(
    f.hab,
    { ...policy, max_wait_ms: 3000, ...patch },
    audit,
    f.verifier,
    undefined,
    "agent",
  );
  const deliveryPolicy = {
    ...policy,
    resource_url: policy.resource_url + "/delivery",
    max_wait_ms: 3000,
    ...patch,
  };
  const delivery = new HabHttpGateway(
    f.hab,
    deliveryPolicy,
    audit,
    f.verifier,
    undefined,
    "delivery",
  );
  const callOn = async (gateway, resourceUrl, who, name, args = {}) => {
    const response = await gateway.fetch(
      request(
        "tools/call",
        { name, arguments: args },
        {
          url: resourceUrl,
          headers: { Authorization: `Bearer fixture-${who}` },
        },
      ),
    );
    return { status: response.status, body: await decode(response) };
  };
  const call = (who, name, args = {}) =>
    callOn(agent, policy.resource_url, who, name, args);
  const callDelivery = (who, name, args = {}) =>
    callOn(delivery, deliveryPolicy.resource_url, who, name, args);
  const okOn = async (fn, ...args) => {
    const { body } = await fn(...args);
    assert.equal(body.error, undefined);
    assert.notEqual(body.result.isError, true, JSON.stringify(body.result));
    return body.result.structuredContent;
  };
  const ok = (...args) => okOn(call, ...args);
  const okDelivery = (...args) => okOn(callDelivery, ...args);
  return {
    ...f,
    a,
    b,
    agent,
    delivery,
    deliveryPolicy,
    call,
    callDelivery,
    ok,
    okDelivery,
  };
}

test("a waiting hab_inbox returns as soon as mail for that agent arrives", async (t) => {
  const f = await setup(t);
  const started = Date.now();
  const waiting = f.ok("b", "hab_inbox", { wait_secs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const sent = await f.ok("a", "hab_send", { to: f.b.address, text: "hi" });
  const inbox = await waiting;
  const took = Date.now() - started;
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].message_id, sent.message_id);
  assert.ok(took >= 250 && took < 2500, `took ${took}ms`);
  assert.equal(typeof inbox.waited_secs, "number");
  // It was read through the normal path: a second read finds nothing new.
  assert.equal((await f.ok("b", "hab_inbox")).messages.length, 0);
});

test("unread mail is returned at once without waiting", async (t) => {
  const f = await setup(t);
  await f.ok("a", "hab_send", { to: f.b.address, text: "already here" });
  const started = Date.now();
  const inbox = await f.ok("b", "hab_inbox", { wait_secs: 10 });
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.waited_secs, 0);
  assert.ok(Date.now() - started < 1000);
});

test("mail for another agent does not end the wait, and the host caps the time", async (t) => {
  const f = await setup(t, { max_wait_ms: 1200 });
  const c = f.enroll("c");
  const started = Date.now();
  const waiting = f.ok("b", "hab_inbox", { wait_secs: 60 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  await f.ok("a", "hab_send", { to: c.address, text: "not for b" });
  const inbox = await waiting;
  const took = Date.now() - started;
  assert.deepEqual(inbox.messages, []);
  assert.ok(took >= 1100 && took < 2500, `took ${took}ms`);
  assert.equal(inbox.waited_secs, 1);
  assert.match(inbox.explanation, /No new messages/);
});

test("without max_wait_ms the host does not wait", async (t) => {
  const f = await setup(t, { max_wait_ms: undefined });
  const started = Date.now();
  const inbox = await f.ok("b", "hab_inbox", { wait_secs: 30 });
  assert.deepEqual(inbox.messages, []);
  assert.equal(inbox.waited_secs, 0);
  assert.ok(Date.now() - started < 1000);
});

test("a newer wait for the same agent ends the older one", async (t) => {
  const f = await setup(t);
  const first = f.ok("b", "hab_inbox", { wait_secs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const second = f.ok("b", "hab_inbox", { wait_secs: 10 });
  const older = await first;
  assert.deepEqual(older.messages, []);
  await f.ok("a", "hab_send", { to: f.b.address, text: "for the newer wait" });
  const newer = await second;
  assert.equal(newer.messages.length, 1);
});

test("holds leave room for other requests", async (t) => {
  const f = await setup(t, { max_active_requests: 3 });
  const c = f.enroll("c");
  // Two holds may run (max_active_requests - 1); a third waiting call answers at once.
  const one = f.ok("b", "hab_inbox", { wait_secs: 2 });
  const two = f.ok("c", "hab_inbox", { wait_secs: 2 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const started = Date.now();
  const three = await f.ok("a", "hab_inbox", { wait_secs: 2 });
  assert.equal(three.waited_secs, 0);
  assert.ok(Date.now() - started < 1000);
  await Promise.all([one, two]);
  void c;
});

test("wait_secs is checked like any other argument", async (t) => {
  const f = await setup(t);
  for (const args of [
    { wait_secs: -1 },
    { wait_secs: 61 },
    { wait_secs: 1.5 },
    { wait_secs: 5, include_read: true },
    { wait_secs: 5, message_id: "m-1" },
  ]) {
    const { body } = await f.call("b", "hab_inbox", args);
    assert.equal(body.result.isError, true, JSON.stringify(args));
    assert.equal(body.result.structuredContent.error, "invalid_request");
    assert.equal(body.result.structuredContent.field, "wait_secs");
  }
  // 0 means no wait and is accepted with the other options.
  assert.deepEqual(
    (await f.ok("b", "hab_inbox", { wait_secs: 0, include_read: true }))
      .messages,
    [],
  );
});

test("the policy rejects an out-of-range max_wait_ms", async (t) => {
  const f = await fixture(t);
  for (const max_wait_ms of [-1, 60001, 1.5])
    assert.throws(
      () =>
        new HabHttpGateway(
          f.hab,
          { ...policy, max_wait_ms },
          { record() {}, note() {} },
          f.verifier,
          undefined,
          "agent",
        ),
      /invalid_mcp_http_policy/,
    );
});

test("the instructions tell agents to wait only when the user wants the answer now", () => {
  assert.match(HAB_AGENT_INSTRUCTIONS, /wait_secs/);
  assert.match(HAB_AGENT_INSTRUCTIONS, /only when your user wants the answer/);
});

test("InboxArrivals wakes one waiter per agent and ignores other agents", async () => {
  const hub = new InboxArrivals();
  const waiting = hub.wait("agent-b", 1000);
  hub.notify("agent-c");
  hub.notify("agent-b");
  assert.equal(await waiting, "arrived");
  assert.equal(hub.waiting, 0);
  const older = hub.wait("agent-b", 1000);
  const newer = hub.wait("agent-b", 50);
  assert.equal(await older, "superseded");
  assert.equal(await newer, "timeout");
  const abort = new AbortController();
  const aborted = hub.wait("agent-b", 1000, abort.signal);
  abort.abort();
  assert.equal(await aborted, "aborted");
  assert.equal(hub.waiting, 0);
});

test("at the hold limit a newer wait for the same agent still replaces the older one", async (t) => {
  const f = await setup(t, { max_active_requests: 2 });
  // One hold fills the limit (max_active_requests - 1).
  const first = f.ok("b", "hab_inbox", { wait_secs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const second = f.ok("b", "hab_inbox", { wait_secs: 10 });
  assert.deepEqual((await first).messages, []);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await f.ok("a", "hab_send", { to: f.b.address, text: "to the newer wait" });
  const newer = await second;
  assert.equal(newer.messages.length, 1);
  assert.equal(newer.messages[0].text, "to the newer wait");
});

test("a superseded wait ends empty without reading mail meant for the newer wait", async (t) => {
  const f = await setup(t);
  const older = f.ok("b", "hab_inbox", { wait_secs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const newer = f.ok("b", "hab_inbox", { wait_secs: 10 });
  // Mail arrives in the same tick the older wait is superseded.
  const sending = f.ok("a", "hab_send", { to: f.b.address, text: "race" });
  const [o, , n] = await Promise.all([older, sending, newer]);
  assert.deepEqual(o.messages, []);
  assert.equal(n.messages.length, 1);
  assert.equal(n.messages[0].text, "race");
});

test("hab_peek with wait_secs wakes on new mail, leaves it unread, and waits past an unread cursor (ADR-039)", async (t) => {
  const f = await setup(t);
  const started = Date.now();
  const waiting = f.okDelivery("b", "hab_peek", { wait_secs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const first = await f.ok("a", "hab_send", { to: f.b.address, text: "m1" });
  const page1 = await waiting;
  const took = Date.now() - started;
  assert.equal(page1.messages.length, 1);
  assert.equal(page1.messages[0].message_id, first.message_id);
  assert.ok(took >= 200 && took < 2500, `took ${took}ms`);
  assert.equal(typeof page1.waited_secs, "number");
  assert.ok(page1.next_cursor);
  // Leaving m1 unread: peeking again without `after` returns immediately.
  const immediate = await f.okDelivery("b", "hab_peek", { wait_secs: 10 });
  assert.equal(immediate.messages.length, 1);
  assert.equal(immediate.waited_secs, 0);
  // Peeking WITH `after: next_cursor` blocks cleanly until m2 arrives, returning only m2.
  const waiting2 = f.okDelivery("b", "hab_peek", {
    after: page1.next_cursor,
    wait_secs: 10,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const second = await f.ok("a", "hab_send", { to: f.b.address, text: "m2" });
  const page2 = await waiting2;
  assert.deepEqual(
    page2.messages.map((m) => m.message_id),
    [second.message_id],
  );
  // Both messages remain unread for hab_inbox.
  assert.equal((await f.ok("b", "hab_inbox")).messages.length, 2);
});

test("hab_peek and hab_inbox waits for the same agent do not supersede each other (ADR-039)", async (t) => {
  const f = await setup(t);
  const peeking = f.okDelivery("b", "hab_peek", { wait_secs: 10 });
  const reading = f.ok("b", "hab_inbox", { wait_secs: 10 });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const sent = await f.ok("a", "hab_send", { to: f.b.address, text: "both" });
  const [peeked, read] = await Promise.all([peeking, reading]);
  // At least the agent received it, and neither waiter was superseded before the send.
  assert.equal(read.messages.length, 1);
  assert.equal(read.messages[0].message_id, sent.message_id);
  assert.ok(typeof peeked.waited_secs === "number");
});

test("hab_peek validates wait_secs just like hab_inbox", async (t) => {
  const f = await setup(t);
  for (const args of [
    { wait_secs: -1 },
    { wait_secs: 61 },
    { wait_secs: 1.5 },
  ]) {
    const { body } = await f.callDelivery("b", "hab_peek", args);
    assert.equal(body.result.isError, true, JSON.stringify(args));
    assert.equal(body.result.structuredContent.error, "invalid_request");
    assert.equal(body.result.structuredContent.field, "wait_secs");
  }
  assert.deepEqual(
    (await f.okDelivery("b", "hab_peek", { wait_secs: 0 })).messages,
    [],
  );
});

test("ReceiptNotifier long-polls past already-shown unread mail and aborts promptly (ADR-039)", async (t) => {
  const f = await setup(t, { max_wait_ms: 4000 });
  const dir = mkdtempSync(join(tmpdir(), "hab-peek-longpoll-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const makeNotifier = () => {
    const hab = new HabNotifierClient({
      policy: {
        resource_url: f.deliveryPolicy.resource_url,
        agent_id: f.b.agent_id,
        max_request_bytes: 65536,
        max_response_bytes: 4 * 1024 * 1024,
        timeout_ms: 10_000,
        max_active_requests: 4,
        max_sse_events: 16,
        max_sse_lines: 4096,
        max_json_depth: 32,
        max_json_nodes: 100_000,
      },
      limits: {
        envelope_bytes: 1024 * 1024,
        text_bytes: 512 * 1024,
        data_bytes: 512 * 1024,
        parts: 32,
        json_depth: 32,
        json_nodes: 100_000,
      },
      authorization: () => "Bearer fixture-b",
      fetch: (input, init) =>
        f.delivery.fetch(new Request(input, init)),
    });
    const screen = new JsonlScreen(join(dir, "screen.jsonl"), "test:session");
    const store = new SQLiteNotices(join(dir, "notices.sqlite"), screen.target);
    t.after(() => store.close());
    return new ReceiptNotifier({ hab, screen, store });
  };
  const notifier = makeNotifier();
  const m1 = await f.ok("a", "hab_send", { to: f.b.address, text: "first" });
  assert.deepEqual(await notifier.check({ wait_secs: 3 }), [m1.message_id]);
  // m1 stays unread; next long-poll holds past m1's cursor and wakes on m2.
  const waiting = notifier.check({ wait_secs: 4 });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const m2 = await f.ok("a", "hab_send", { to: f.b.address, text: "second" });
  assert.deepEqual(await waiting, [m2.message_id]);

  // Cold restart with m1 & m2 already known in SQLite: advances cursor and waits for m3.
  const restarted = makeNotifier();
  const waiting3 = restarted.check({ wait_secs: 4 });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const m3 = await f.ok("a", "hab_send", { to: f.b.address, text: "third" });
  assert.deepEqual(await waiting3, [m3.message_id]);

  // Aborting signal cancels an in-flight long-poll promptly.
  const abort = new AbortController();
  const started = Date.now();
  const cancelled = restarted.check({ wait_secs: 4, signal: abort.signal });
  setTimeout(() => abort.abort(), 150);
  await assert.rejects(cancelled, { code: "aborted" });
  assert.ok(Date.now() - started < 1500);
});
