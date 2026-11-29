/**
 * Read-only doorbell state projection, presence derivation, and recipient inbox reminders
 * over `events.sqlite` (ADR-027 / ADR-032 / ADR-034).
 */
import { DatabaseSync } from "node:sqlite";
import { NOT_OBSERVED, derivePresence } from "../presence.ts";
import type { Presence, PresenceReceive } from "../presence.ts";
import { HAB_EVENT_NAME } from "./webhook.ts";
import { STATIC_PREFIX } from "./store.ts";
import type { Arrival, HabEventStore } from "./store.ts";

/**
 * What the recipient's own MCP results say about mail it has not read (ADR-027). The
 * recipient sees it the next time it calls any HAB tool, so an agent whose event task did
 * not run learns that the doorbell rang and nothing read the inbox.
 */
export interface InboxReminder {
  unread: number;
  /** More than `unread` messages wait. */
  more: boolean;
  oldest_unread_at: string;
  /** The earliest doorbell a callback accepted with a 2xx for mail still unread, if any. */
  doorbell_delivered_at: string | null;
  /** A doorbell was accepted for this mail at least `unanswered_after_ms` ago. */
  doorbell_unanswered: boolean;
  explanation: string;
}

export interface DoorbellState {
  /** Live subscriptions and the latest lifetime among them. */
  live: number;
  /** How many of the live ones the operator registered (ADR-029); they never expire. */
  operator: number;
  until: number | null;
  /** When the last subscription ended without a renewal, and why. */
  lapsed_at: number | null;
  reason: "expired" | "gone" | "unsubscribed" | null;
  /** The latest ring, the HTTP status the callback answered (0: no answer) and the last 2xx. */
  rang_at: number | null;
  status: number | null;
  delivered_at: number | null;
  /** When the recipient last read its own inbox with hab_inbox (ADR-032). */
  inbox_read_at: number | null;
  /** Since when the product has reported this address's session as ended (ADR-032). */
  absent_since: number | null;
  /** When the newest live doorbell was registered; an older failed ring was for another one. */
  live_since: number | null;
}

/**
 * Read-only view of every recipient's doorbell for operators (`hab-admin status`). No
 * callback URLs or secrets. Subscriptions past their lifetime count as lapsed even before
 * the dispatcher removes them, since a stopped host cannot ring them either.
 */
export function readDoorbells(
  store: string,
  now = Date.now(),
): Map<string, DoorbellState> {
  const db = new DatabaseSync(store, { readOnly: true, timeout: 5000 });
  try {
    return collectDoorbells(db, now);
  } finally {
    db.close();
  }
}

/** The same view from an open events store; `only` limits it to one recipient. */
export function collectDoorbells(
  db: DatabaseSync,
  now: number,
  only?: string,
): Map<string, DoorbellState> {
  const result = new Map<string, DoorbellState>();
  const filter = only === undefined ? "" : " WHERE agent_id=?";
  const args = only === undefined ? [] : [only];
  const tables = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
        name: string;
      }[]
    ).map((row) => row.name),
  );
  const entry = (agentId: string) => {
    let state = result.get(agentId);
    if (!state) {
      state = {
        live: 0,
        operator: 0,
        until: null,
        lapsed_at: null,
        reason: null,
        rang_at: null,
        status: null,
        delivered_at: null,
        inbox_read_at: null,
        absent_since: null,
        live_since: null,
      };
      result.set(agentId, state);
    }
    return state;
  };
  if (tables.has("hab_event_lapses"))
    for (const row of db
      .prepare(
        "SELECT agent_id,lapsed_at,reason FROM hab_event_lapses" + filter,
      )
      .all(...args) as unknown as {
      agent_id: string;
      lapsed_at: number;
      reason: DoorbellState["reason"];
    }[]) {
      const state = entry(row.agent_id);
      state.lapsed_at = row.lapsed_at;
      state.reason = row.reason;
    }
  if (tables.has("hab_event_absent"))
    for (const row of db
      .prepare("SELECT agent_id,since FROM hab_event_absent" + filter)
      .all(...args) as unknown as { agent_id: string; since: number }[])
      entry(row.agent_id).absent_since = row.since;
  if (tables.has("hab_event_inbox_reads"))
    for (const row of db
      .prepare("SELECT agent_id,read_at FROM hab_event_inbox_reads" + filter)
      .all(...args) as unknown as { agent_id: string; read_at: number }[])
      entry(row.agent_id).inbox_read_at = row.read_at;
  if (tables.has("hab_event_rings"))
    for (const row of db
      .prepare(
        "SELECT agent_id,rang_at,status,delivered_at FROM hab_event_rings" +
          filter,
      )
      .all(...args) as unknown as {
      agent_id: string;
      rang_at: number;
      status: number;
      delivered_at: number | null;
    }[]) {
      const state = entry(row.agent_id);
      state.rang_at = row.rang_at;
      state.status = row.status;
      state.delivered_at = row.delivered_at;
    }
  if (tables.has("hab_event_subscriptions"))
    for (const row of db
      .prepare(
        `SELECT id,agent_id,expires_at,created_at FROM hab_event_subscriptions
           WHERE 1=1${tables.has("hab_event_operator_pauses") ? " AND id NOT IN (SELECT subscription_id FROM hab_event_operator_pauses)" : ""}${only === undefined ? "" : " AND agent_id=?"}
           ORDER BY expires_at`,
      )
      .all(...args) as unknown as {
      id: string;
      agent_id: string;
      expires_at: number;
      created_at: number;
    }[]) {
      const state = entry(row.agent_id);
      if (row.id.startsWith(STATIC_PREFIX) || row.expires_at > now)
        state.live_since = Math.max(state.live_since ?? 0, row.created_at);
      // Operator-registered doorbells (ADR-029) never expire; they have no lifetime to show.
      if (row.id.startsWith(STATIC_PREFIX)) {
        state.live += 1;
        state.operator += 1;
      } else if (row.expires_at > now) {
        state.live += 1;
        state.until = row.expires_at;
      } else if ((state.lapsed_at ?? 0) < row.expires_at) {
        state.lapsed_at = row.expires_at;
        state.reason = "expired";
      }
    }
  return result;
}

/** ADR-034: derive observable presence for one agent without ever throwing. */
export function deriveAgentPresence(
  db: DatabaseSync,
  agentId: string,
  receive: PresenceReceive | null,
  now: number,
): Presence {
  try {
    return derivePresence(
      collectDoorbells(db, now, agentId).get(agentId),
      receive,
      now,
    );
  } catch {
    return NOT_OBSERVED;
  }
}

/** Build the caller's unread/unanswered-doorbell reminder (ADR-027). */
export function buildInboxReminder(
  store: HabEventStore,
  agentId: string,
  unread: readonly Arrival[],
  reading: boolean,
  now: number,
  unansweredAfter: number,
): InboxReminder | null {
  if (!unread.length) return null;
  const delivered = store.earliestAccepted(agentId, unread);
  const oldest = unread[0].accepted_at;
  const unanswered = delivered !== null && now - delivered >= unansweredAfter;
  if (reading && !unanswered) return null;
  const rang = delivered === null ? "" : new Date(delivered).toISOString();
  return {
    unread: unread.length,
    more: unread.length >= 50,
    oldest_unread_at: new Date(oldest).toISOString(),
    doorbell_delivered_at: delivered === null ? null : rang,
    doorbell_unanswered: unanswered,
    explanation: unanswered
      ? `HAB rang your doorbell (${HAB_EVENT_NAME}) at ${rang} and it was accepted, but the mail is still unread, so the task that should react to the event may not be running. ${reading ? "Show each notice to your user" : "Call hab_inbox now, show each notice to your user"} and tell them that the doorbell rang but nothing read the inbox, so they can check that the event task is on.`
      : "Unread HAB mail is waiting. Call hab_inbox and show each notice to your user.",
  };
}
