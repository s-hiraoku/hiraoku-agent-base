/**
 * SQLite persistence for HAB MCP Events subscriptions, operator doorbells, quiet/rering
 * tracking, inbox reads, and recipient absence (ADR-022 / ADR-024 / ADR-027 / ADR-029 /
 * ADR-030 / ADR-032).
 */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ensurePrivateFile } from "../../agent-notify/private-file.ts";
import {
  HAB_EVENT_NAME,
  doorbellSecret,
  operatorCallbackUrl,
} from "./webhook.ts";

/**
 * Operator-registered doorbells (ADR-029) live in the same table under this ID prefix. They
 * never expire, take no subscriber slot and cannot be unsubscribed through MCP.
 */
export const STATIC_PREFIX = "hab_static_";
export const NEVER = 8_640_000_000_000_000;

export interface Arrival {
  accepted_at: number;
  sender_id: string;
  message_id: string;
}

export interface SubscriptionRow {
  id: string;
  agent_id: string;
  url: string;
  secret: string;
  expires_at: number;
  cursor: string | null;
  failures: number;
  /** The message the failures were counted for; another message starts from zero. */
  failing: string | null;
  next_at: number;
  created_at: number;
}

/** One doorbell the operator registered for an address (ADR-029). */
export interface RegisteredDoorbell {
  agent_id: string;
  url: string;
  secret_file: string;
  added_at: number;
}

export interface StaticDoorbell {
  agent_id: string;
  url: string;
  /** Undefined while an existing managed registration cannot resolve its secret file. */
  secret: string | undefined;
  /**
   * Changes each time the operator registers the doorbell again (`hab:admin doorbell
   * add`), so a registration repeated after a 410 removed the callback is applied anew.
   */
  revision?: number;
}

export interface DueRering {
  subscription_id: string;
  sender_id: string;
  message_id: string;
  accepted_at: number;
}

export interface QuietRecord {
  sender_id: string;
  message_id: string;
  rang_at: number;
}

/** Deterministic ID for an agent subscription. */
export function subscriptionId(agentId: string, url: string): string {
  return (
    "hab_sub_" +
    createHash("sha256")
      .update(JSON.stringify([agentId, url, HAB_EVENT_NAME, {}]))
      .digest("hex")
      .slice(0, 32)
  );
}

/** Deterministic ID for an operator-registered doorbell. */
export function staticSubscriptionId(agentId: string, url: string): string {
  return (
    STATIC_PREFIX +
    createHash("sha256")
      .update(JSON.stringify([agentId, url]))
      .digest("hex")
      .slice(0, 32)
  );
}

export class HabEventStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    ensurePrivateFile(path, "unsafe_event_store");
    this.#db = new DatabaseSync(path, { timeout: 5000 });
    this.#db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS hab_event_subscriptions (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, url TEXT NOT NULL,
        secret TEXT NOT NULL, expires_at INTEGER NOT NULL, cursor TEXT,
        failures INTEGER NOT NULL DEFAULT 0, failing TEXT, next_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hab_event_callbacks (
        agent_id TEXT NOT NULL, url TEXT NOT NULL, verified_until INTEGER NOT NULL,
        PRIMARY KEY(agent_id, url));
      CREATE TABLE IF NOT EXISTS hab_event_clock (
        id INTEGER PRIMARY KEY CHECK(id=1), alive_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hab_event_lapses (
        agent_id TEXT PRIMARY KEY, lapsed_at INTEGER NOT NULL,
        reason TEXT NOT NULL CHECK(reason IN ('expired','gone','unsubscribed')));
      CREATE TABLE IF NOT EXISTS hab_event_rings (
        agent_id TEXT PRIMARY KEY, rang_at INTEGER NOT NULL, status INTEGER NOT NULL,
        delivered_at INTEGER);
      CREATE TABLE IF NOT EXISTS hab_event_rerings (
        subscription_id TEXT NOT NULL, sender_id TEXT NOT NULL, message_id TEXT NOT NULL,
        accepted_at INTEGER NOT NULL, due_at INTEGER NOT NULL,
        PRIMARY KEY(subscription_id, sender_id, message_id));
      CREATE TABLE IF NOT EXISTS hab_event_accepted (
        agent_id TEXT NOT NULL, sender_id TEXT NOT NULL, message_id TEXT NOT NULL,
        accepted_at INTEGER NOT NULL,
        PRIMARY KEY(agent_id, sender_id, message_id));
      CREATE TABLE IF NOT EXISTS hab_event_quiet (
        subscription_id TEXT PRIMARY KEY, sender_id TEXT NOT NULL, message_id TEXT NOT NULL,
        rang_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hab_event_inbox_reads (
        agent_id TEXT PRIMARY KEY, read_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hab_event_gone (
        agent_id TEXT PRIMARY KEY, count INTEGER NOT NULL, last_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hab_event_doorbells (
        agent_id TEXT PRIMARY KEY, url TEXT NOT NULL, secret_file TEXT NOT NULL,
        added_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hab_event_absent (
        agent_id TEXT PRIMARY KEY, since INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hab_event_operator_pauses (
        subscription_id TEXT PRIMARY KEY);`);
  }

  /** Exposed for read-only diagnostics/presence queries within src/hab/events/. */
  get raw(): DatabaseSync {
    return this.#db;
  }

  /**
   * Bring the store up to the present: credit host downtime/sleep against live dynamic
   * subscriptions (ADR-024), retire expired subscriptions into `hab_event_lapses`, and
   * prune expired callback verifications and old first-acceptance timestamps.
   */
  settle(now: number, outageAfter: number, maxTtl: number) {
    const clock = this.#db
      .prepare("SELECT alive_at FROM hab_event_clock WHERE id=1")
      .get() as { alive_at: number } | undefined;
    if (clock && now - clock.alive_at > outageAfter)
      this.#db
        .prepare(
          `UPDATE hab_event_subscriptions SET expires_at=expires_at+? WHERE expires_at>? AND id NOT LIKE '${STATIC_PREFIX}%'`,
        )
        .run(Math.min(now - clock.alive_at, maxTtl), clock.alive_at);
    this.#db
      .prepare(
        `INSERT INTO hab_event_clock (id,alive_at) VALUES (1,?)
         ON CONFLICT(id) DO UPDATE SET alive_at=max(alive_at,excluded.alive_at)`,
      )
      .run(now);
    const expired = this.#db
      .prepare(
        "SELECT id,agent_id,expires_at FROM hab_event_subscriptions WHERE expires_at<=? ORDER BY expires_at",
      )
      .all(now) as unknown as {
      id: string;
      agent_id: string;
      expires_at: number;
    }[];
    for (const row of expired)
      this.endSubscription(row.id, row.agent_id, "expired", row.expires_at);
    this.#db
      .prepare("DELETE FROM hab_event_callbacks WHERE verified_until<=?")
      .run(now);
    // Mail expires unread after 7 days, so older first acceptances can no longer matter.
    this.#db
      .prepare("DELETE FROM hab_event_accepted WHERE accepted_at<=?")
      .run(now - 8 * 86_400_000);
  }

  /** Remove a subscription and remember when and why the recipient's doorbell stopped. */
  endSubscription(
    id: string,
    agentId: string,
    reason: "expired" | "gone" | "unsubscribed",
    at: number,
  ) {
    const removed = this.#db
      .prepare("DELETE FROM hab_event_subscriptions WHERE id=? AND agent_id=?")
      .run(id, agentId);
    this.#db
      .prepare("DELETE FROM hab_event_quiet WHERE subscription_id=?")
      .run(id);
    if (!removed.changes) return;
    this.#db
      .prepare("DELETE FROM hab_event_rerings WHERE subscription_id=?")
      .run(id);
    this.#db
      .prepare(
        `INSERT INTO hab_event_lapses (agent_id,lapsed_at,reason) VALUES (?,?,?)
         ON CONFLICT(agent_id) DO UPDATE SET lapsed_at=excluded.lapsed_at, reason=excluded.reason`,
      )
      .run(agentId, at, reason);
  }

  deleteSubscription(id: string) {
    this.#db.prepare("DELETE FROM hab_event_subscriptions WHERE id=?").run(id);
    this.#db
      .prepare("DELETE FROM hab_event_quiet WHERE subscription_id=?")
      .run(id);
  }

  /** Whether a live subscription exists: an expired one awaiting cleanup takes a new slot. */
  hasLive(id: string, now: number): boolean {
    return !!this.#db
      .prepare(
        "SELECT 1 FROM hab_event_subscriptions WHERE id=? AND expires_at>?",
      )
      .get(id, now);
  }

  countDynamic(agentId: string, now: number): number {
    return (
      this.#db
        .prepare(
          `SELECT count(*) n FROM hab_event_subscriptions WHERE agent_id=? AND expires_at>? AND id NOT LIKE '${STATIC_PREFIX}%'`,
        )
        .get(agentId, now) as { n: number }
    ).n;
  }

  upsertDynamic(
    id: string,
    agentId: string,
    url: string,
    secret: string,
    expires: number,
    now: number,
  ) {
    // A refresh keeps its place in the mail; only the secret and lifetime change.
    this.#db
      .prepare(
        `INSERT INTO hab_event_subscriptions (id,agent_id,url,secret,expires_at,created_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET secret=excluded.secret, expires_at=excluded.expires_at`,
      )
      .run(id, agentId, url, secret, expires, now);
    this.#db
      .prepare("DELETE FROM hab_event_lapses WHERE agent_id=?")
      .run(agentId);
  }

  isCallbackVerified(agentId: string, url: string, now: number): boolean {
    const cached = this.#db
      .prepare(
        "SELECT verified_until FROM hab_event_callbacks WHERE agent_id=? AND url=?",
      )
      .get(agentId, url) as { verified_until: number } | undefined;
    return !!cached && cached.verified_until > now;
  }

  markCallbackVerified(agentId: string, url: string, verifiedUntil: number) {
    this.#db
      .prepare(
        `INSERT INTO hab_event_callbacks (agent_id,url,verified_until) VALUES (?,?,?)
         ON CONFLICT(agent_id,url) DO UPDATE SET verified_until=excluded.verified_until`,
      )
      .run(agentId, url, verifiedUntil);
  }

  /**
   * Apply the operator-registered doorbells (ADR-029) in one transaction: add or update
   * listed entries, pause registrations whose secret file is temporarily unavailable, and
   * remove entries no longer listed.
   */
  applyStaticDoorbells(
    doorbells: readonly StaticDoorbell[],
    now: number,
    latestCursorFor: (agentId: string) => Arrival | null,
  ) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const keep = new Set<string>();
      for (const doorbell of doorbells) {
        const url = operatorCallbackUrl(doorbell.url).href;
        const id = staticSubscriptionId(doorbell.agent_id, url);
        keep.add(id);
        if (doorbell.secret === undefined) {
          // Keep the callback identity and cursor while its file is unavailable.
          this.#db
            .prepare(
              `INSERT OR IGNORE INTO hab_event_operator_pauses (subscription_id)
               SELECT id FROM hab_event_subscriptions WHERE id=?`,
            )
            .run(id);
          continue;
        }
        const secret = doorbellSecret(doorbell.secret);
        this.#db
          .prepare(
            "DELETE FROM hab_event_operator_pauses WHERE subscription_id=?",
          )
          .run(id);
        if (this.hasLive(id, now)) {
          this.#db
            .prepare("UPDATE hab_event_subscriptions SET secret=? WHERE id=?")
            .run(secret, id);
          continue;
        }
        // An older host may have left a pending repeat when ending this callback.
        // The same URL reuses the subscription ID, but starts a new registration.
        this.#db
          .prepare("DELETE FROM hab_event_rerings WHERE subscription_id=?")
          .run(id);
        // ADR-032: a doorbell the operator newly registers means the product is back for
        // this address. An unchanged one on restart took the branch above and keeps absence.
        this.notePresent(doorbell.agent_id);
        const cursor = latestCursorFor(doorbell.agent_id);
        this.#db
          .prepare(
            `INSERT INTO hab_event_subscriptions (id,agent_id,url,secret,expires_at,cursor,created_at)
             VALUES (?,?,?,?,?,?,?)`,
          )
          .run(
            id,
            doorbell.agent_id,
            url,
            secret,
            NEVER,
            cursor ? JSON.stringify(cursor) : null,
            now,
          );
      }
      const existing = this.#db
        .prepare(
          `SELECT id FROM hab_event_subscriptions WHERE id LIKE '${STATIC_PREFIX}%'`,
        )
        .all() as { id: string }[];
      for (const { id } of existing)
        if (!keep.has(id)) {
          this.#db
            .prepare("DELETE FROM hab_event_subscriptions WHERE id=?")
            .run(id);
          this.#db
            .prepare(
              "DELETE FROM hab_event_operator_pauses WHERE subscription_id=?",
            )
            .run(id);
          this.#db
            .prepare("DELETE FROM hab_event_quiet WHERE subscription_id=?")
            .run(id);
          this.#db
            .prepare("DELETE FROM hab_event_rerings WHERE subscription_id=?")
            .run(id);
        }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Operator doorbells registered with `hab:admin doorbell add` (ADR-029, plan 3). */
  registeredDoorbells(): RegisteredDoorbell[] {
    return (
      this.#db
        .prepare(
          "SELECT agent_id,url,secret_file,added_at FROM hab_event_doorbells ORDER BY agent_id",
        )
        .all() as unknown as RegisteredDoorbell[]
    ).map((row) => ({ ...row }));
  }

  /** Active subscriptions, without secrets (for operators and tests). */
  listActiveSubscriptions(): Omit<SubscriptionRow, "secret" | "next_at">[] {
    return (
      this.#db
        .prepare(
          `SELECT id,agent_id,url,expires_at,cursor,failures FROM hab_event_subscriptions
           WHERE id NOT IN (SELECT subscription_id FROM hab_event_operator_pauses) ORDER BY id`,
        )
        .all() as unknown as Omit<SubscriptionRow, "secret" | "next_at">[]
    ).map((row) => ({ ...row }));
  }

  dueSubscriptions(now: number): SubscriptionRow[] {
    return this.#db
      .prepare(
        `SELECT * FROM hab_event_subscriptions WHERE next_at<=?
         AND id NOT IN (SELECT subscription_id FROM hab_event_operator_pauses) ORDER BY id`,
      )
      .all(now) as unknown as SubscriptionRow[];
  }

  getLiveUnpaused(id: string, now: number): SubscriptionRow | undefined {
    return this.#db
      .prepare(
        `SELECT * FROM hab_event_subscriptions WHERE id=? AND expires_at>?
         AND id NOT IN (SELECT subscription_id FROM hab_event_operator_pauses)`,
      )
      .get(id, now) as unknown as SubscriptionRow | undefined;
  }

  getLive(id: string, now: number): SubscriptionRow | undefined {
    return this.#db
      .prepare(
        "SELECT * FROM hab_event_subscriptions WHERE id=? AND expires_at>?",
      )
      .get(id, now) as unknown as SubscriptionRow | undefined;
  }

  saveDeliveryState(
    id: string,
    cursor: Arrival | null,
    failures: number,
    failing: string | null,
    nextAt: number,
  ) {
    this.#db
      .prepare(
        "UPDATE hab_event_subscriptions SET cursor=?, failures=?, failing=?, next_at=? WHERE id=?",
      )
      .run(
        cursor ? JSON.stringify(cursor) : null,
        failures,
        failing,
        nextAt,
        id,
      );
  }

  recordRing(agentId: string, status: number, now: number) {
    this.#db
      .prepare(
        `INSERT INTO hab_event_rings (agent_id,rang_at,status,delivered_at) VALUES (?,?,?,?)
         ON CONFLICT(agent_id) DO UPDATE SET rang_at=excluded.rang_at, status=excluded.status,
           delivered_at=coalesce(excluded.delivered_at, delivered_at)`,
      )
      .run(agentId, now, status, status >= 200 && status <= 299 ? now : null);
  }

  recordAccepted(
    agentId: string,
    senderId: string,
    messageId: string,
    at: number,
  ) {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO hab_event_accepted (agent_id,sender_id,message_id,accepted_at)
         VALUES (?,?,?,?)`,
      )
      .run(agentId, senderId, messageId, at);
  }

  earliestAccepted(agentId: string, unread: readonly Arrival[]): number | null {
    const first = this.#db.prepare(
      "SELECT accepted_at FROM hab_event_accepted WHERE agent_id=? AND sender_id=? AND message_id=?",
    );
    let delivered: number | null = null;
    for (const key of unread) {
      const row = first.get(agentId, key.sender_id, key.message_id) as
        { accepted_at: number } | undefined;
      if (row && (delivered === null || row.accepted_at < delivered))
        delivered = row.accepted_at;
    }
    return delivered;
  }

  recordQuiet(
    subscriptionId: string,
    senderId: string,
    messageId: string,
    at: number,
  ) {
    this.#db
      .prepare(
        `INSERT INTO hab_event_quiet (subscription_id,sender_id,message_id,rang_at)
         VALUES (?,?,?,?) ON CONFLICT(subscription_id) DO UPDATE SET
           sender_id=excluded.sender_id, message_id=excluded.message_id, rang_at=excluded.rang_at`,
      )
      .run(subscriptionId, senderId, messageId, at);
  }

  getQuiet(subscriptionId: string): QuietRecord | undefined {
    return this.#db
      .prepare(
        "SELECT sender_id,message_id,rang_at FROM hab_event_quiet WHERE subscription_id=?",
      )
      .get(subscriptionId) as QuietRecord | undefined;
  }

  hasDueRering(subscriptionId: string, now: number): boolean {
    return !!this.#db
      .prepare(
        "SELECT 1 FROM hab_event_rerings WHERE subscription_id=? AND due_at<=? LIMIT 1",
      )
      .get(subscriptionId, now);
  }

  scheduleRering(subscriptionId: string, arrival: Arrival, dueAt: number) {
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO hab_event_rerings
           (subscription_id,sender_id,message_id,accepted_at,due_at) VALUES (?,?,?,?,?)`,
      )
      .run(
        subscriptionId,
        arrival.sender_id,
        arrival.message_id,
        arrival.accepted_at,
        dueAt,
      );
  }

  dueRerings(now: number): DueRering[] {
    return this.#db
      .prepare(
        `SELECT * FROM hab_event_rerings WHERE due_at<=?
         AND subscription_id NOT IN (SELECT subscription_id FROM hab_event_operator_pauses)
         ORDER BY due_at LIMIT 10`,
      )
      .all(now) as unknown as DueRering[];
  }

  deleteRering(subscriptionId: string, senderId: string, messageId: string) {
    this.#db
      .prepare(
        "DELETE FROM hab_event_rerings WHERE subscription_id=? AND sender_id=? AND message_id=?",
      )
      .run(subscriptionId, senderId, messageId);
  }

  noteGone(
    agentId: string,
    now: number,
    absentSpacing: number,
    absentAfter: number,
  ) {
    const last = this.#db
      .prepare("SELECT last_at FROM hab_event_gone WHERE agent_id=?")
      .get(agentId) as { last_at: number } | undefined;
    if (last && now - last.last_at < absentSpacing) return;
    this.#db
      .prepare(
        `INSERT INTO hab_event_gone (agent_id,count,last_at) VALUES (?,1,?)
         ON CONFLICT(agent_id) DO UPDATE SET count=count+1, last_at=excluded.last_at`,
      )
      .run(agentId, now);
    const row = this.#db
      .prepare("SELECT count FROM hab_event_gone WHERE agent_id=?")
      .get(agentId) as { count: number };
    if (row.count >= absentAfter)
      this.#db
        .prepare(
          "INSERT OR IGNORE INTO hab_event_absent (agent_id,since) VALUES (?,?)",
        )
        .run(agentId, now);
  }

  notePresent(agentId: string) {
    this.#db
      .prepare("DELETE FROM hab_event_gone WHERE agent_id=?")
      .run(agentId);
    this.#db
      .prepare("DELETE FROM hab_event_absent WHERE agent_id=?")
      .run(agentId);
  }

  isAbsentAgent(agentId: string): boolean {
    return !!this.#db
      .prepare("SELECT 1 FROM hab_event_absent WHERE agent_id=?")
      .get(agentId);
  }

  absentAgentIds(): string[] {
    return (
      this.#db.prepare("SELECT agent_id FROM hab_event_absent").all() as {
        agent_id: string;
      }[]
    ).map((row) => row.agent_id);
  }

  noteInboxRead(agentId: string, now: number) {
    this.#db
      .prepare(
        `INSERT INTO hab_event_inbox_reads (agent_id,read_at) VALUES (?,?)
         ON CONFLICT(agent_id) DO UPDATE SET read_at=excluded.read_at`,
      )
      .run(agentId, now);
  }

  close() {
    this.#db.close();
  }
}
