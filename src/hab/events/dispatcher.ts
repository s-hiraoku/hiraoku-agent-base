/**
 * MCP events coordinator & delivery scheduler for new HAB mail (ADR-022).
 * Composes `HabEventStore`, webhook signing/transport (`webhook.ts`), and read-only
 * diagnostics/reminders (`diagnostics.ts`). Constructing starts nothing; `start()` runs
 * the dispatcher.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Presence, PresenceReceive } from "../presence.ts";
import {
  HAB_EVENT_NAME,
  HabEventError,
  buildWebhookHeaders,
  callbackFailed,
  callbackUrl,
  createWebhookPost,
  habEventDefinition,
  habEventParamSchemas,
  invalid,
  sessionReason,
  subscribeParams,
  webhookKey,
} from "./webhook.ts";
import type { WebhookPost } from "./webhook.ts";
import { HabEventStore, subscriptionId } from "./store.ts";
import type {
  Arrival,
  RegisteredDoorbell,
  StaticDoorbell,
  SubscriptionRow,
} from "./store.ts";
import { buildInboxReminder, deriveAgentPresence } from "./diagnostics.ts";
import type { InboxReminder } from "./diagnostics.ts";

/** What the host's HAB service gives the event module. */
export interface HabEventSource {
  /** Who the verified caller receives as; throws when it may not read an inbox. */
  eventRecipient(context: unknown): { agent_id: string; address: string };
  arrivals(agentId: string, after: Arrival | null, limit: number): Arrival[];
  addressOf(agentId: string): string | undefined;
  /** The product session behind the address (ADR-032); without it the doorbell names none. */
  sessionOf?(agentId: string): string | undefined;
  /** Whether one message still waits unread; without it the doorbell is never rung again. */
  unread?(agentId: string, key: Omit<Arrival, "accepted_at">): boolean;
}

export interface HabEventOptions {
  /** Absolute path of the owner-only subscription store. */
  store: string;
  /**
   * Asked at the start of every pass for the operator doorbells that should ring now.
   * A set different from the last one applied is applied; one that fails to apply is
   * tried again next pass. Lets the host pick up `hab:admin doorbell` without a restart.
   */
  doorbells?: () => readonly StaticDoorbell[];
  /** Lifetime granted when the client asks for none (default 1 hour). */
  default_ttl_ms?: number;
  /** Longest lifetime granted; a revoked connection stops at the latest then (default 24 h). */
  max_ttl_ms?: number;
  /** Subscriptions per recipient (default 8). */
  max_per_agent?: number;
  /** How often the dispatcher looks for new mail (default 3 s). */
  poll_ms?: number;
  /**
   * A gap longer than this between dispatcher ticks means the host was stopped or the
   * machine slept (default 60 s; never less than three polls). That time is not counted
   * against the subscriptions alive when the gap began.
   */
  outage_after_ms?: number;
  /**
   * How long a message may stay unread after its doorbell was accepted before HAB counts the
   * doorbell as unanswered: it rings once more and tells the recipient in its next tool
   * result (default 5 minutes; ADR-027).
   */
  unanswered_after_ms?: number;
  /** Ring once more for an unanswered doorbell (default true). */
  rering?: boolean;
  /**
   * Hold newer mail's doorbell while the subscription's last accepted doorbell is younger
   * than `unanswered_after_ms` and its mail is still unread (default true; ADR-030).
   */
  quiet?: boolean;
  /**
   * ADR-032: how many doorbells in a row the product must answer `410` with
   * `{"reason":"session_gone"}` before the address counts as absent (default 3).
   */
  absent_after?: number;
  /**
   * ADR-032: a session_gone answer within this long of the last counted one is not counted
   * again (default 60 s). One product reading answered for a pile of unread mail must not
   * add up to "in a row".
   */
  absent_spacing_ms?: number;
  post?: WebhookPost;
  now?: () => number;
}

const MAX_ATTEMPTS = 8;
/** What #ring reports when the product answered 410 with reason session_gone (ADR-032). */
const SESSION_GONE = -1;

export class HabEvents {
  readonly #source: HabEventSource;
  readonly #store: HabEventStore;
  readonly #post: WebhookPost;
  readonly #absentAfter: number;
  readonly #absentSpacing: number;
  readonly #now: () => number;
  readonly #defaultTtl: number;
  readonly #maxTtl: number;
  readonly #maxPerAgent: number;
  readonly #pollMs: number;
  readonly #outageAfter: number;
  readonly #unansweredAfter: number;
  readonly #rering: boolean;
  readonly #quiet: boolean;
  readonly #doorbells: HabEventOptions["doorbells"];
  #doorbellsApplied: string | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<void> | undefined;

  constructor(source: HabEventSource, options: HabEventOptions) {
    this.#source = source;
    this.#post = options.post ?? createWebhookPost();
    this.#absentAfter = options.absent_after ?? 3;
    this.#absentSpacing = options.absent_spacing_ms ?? 60_000;
    this.#now = options.now ?? Date.now;
    this.#maxTtl = options.max_ttl_ms ?? 86_400_000;
    this.#defaultTtl = Math.min(
      options.default_ttl_ms ?? 3_600_000,
      this.#maxTtl,
    );
    this.#maxPerAgent = options.max_per_agent ?? 8;
    this.#pollMs = options.poll_ms ?? 3000;
    // Never at or below the ordinary tick spacing, or every tick would extend lifetimes.
    this.#outageAfter = Math.max(
      options.outage_after_ms ?? 60_000,
      3 * this.#pollMs,
    );
    this.#unansweredAfter = options.unanswered_after_ms ?? 300_000;
    this.#rering = options.rering ?? true;
    this.#quiet = options.quiet ?? true;
    this.#doorbells = options.doorbells;
    this.#store = new HabEventStore(options.store);
  }

  #settle() {
    this.#store.settle(this.#now(), this.#outageAfter, this.#maxTtl);
  }

  list(context: unknown) {
    this.#source.eventRecipient(context);
    return { events: [habEventDefinition] };
  }

  #identity(context: unknown, params: { name: string; arguments?: object }) {
    if (params.name !== HAB_EVENT_NAME) throw invalid("unknown_event");
    if (params.arguments && Object.keys(params.arguments).length)
      throw invalid("invalid_arguments");
    return this.#source.eventRecipient(context);
  }

  async subscribe(context: unknown, raw: unknown) {
    const parsed = subscribeParams.safeParse(raw);
    if (!parsed.success) throw invalid("invalid_params");
    const params = parsed.data;
    if (params.delivery.mode !== "webhook")
      throw invalid("unsupported_delivery");
    const recipient = this.#identity(context, params);
    const url = callbackUrl(params.delivery.url).href;
    const secret = params.delivery.secret;
    webhookKey(secret);
    const id = subscriptionId(recipient.agent_id, url);
    this.#settle();
    const now = this.#now();
    if (
      !this.#store.hasLive(id, now) &&
      this.#store.countDynamic(recipient.agent_id, now) >= this.#maxPerAgent
    )
      throw invalid("too_many_subscriptions");
    await this.#verify(recipient.agent_id, url, String(secret), id);
    // Settled again after the network wait and before the write: the new lifetime must
    // not be mistaken for one that was alive before a gap.
    this.#settle();
    const afterWait = this.#now();
    const requested = params.ttlMs ?? this.#defaultTtl;
    const ttl = Math.max(60_000, Math.min(requested, this.#maxTtl));
    const expires = afterWait + ttl;
    // Checked again after the network wait, with no await before the insert, so
    // concurrent subscribes cannot together pass the per-recipient limit.
    const alreadyLive = this.#store.hasLive(id, afterWait);
    if (
      !alreadyLive &&
      this.#store.countDynamic(recipient.agent_id, afterWait) >=
        this.#maxPerAgent
    )
      throw invalid("too_many_subscriptions");
    // ADR-032: a new subscription (not a refresh) means the product is back for this
    // address, so an earlier "session gone" no longer holds.
    if (!alreadyLive) this.#store.notePresent(recipient.agent_id);
    this.#store.upsertDynamic(
      id,
      recipient.agent_id,
      url,
      String(secret),
      expires,
      now,
    );
    return {
      id,
      refreshBefore: new Date(expires).toISOString(),
      cursor: null,
      truncated: false,
    };
  }

  unsubscribe(context: unknown, raw: unknown) {
    const parsed = habEventParamSchemas.unsubscribe.safeParse(raw);
    if (!parsed.success) throw invalid("invalid_params");
    const recipient = this.#identity(context, parsed.data);
    let url: string;
    try {
      url = callbackUrl(parsed.data.delivery.url).href;
    } catch {
      return {};
    }
    this.#store.endSubscription(
      subscriptionId(recipient.agent_id, url),
      recipient.agent_id,
      "unsubscribed",
      this.#now(),
    );
    return {};
  }

  async #verify(agentId: string, url: string, secret: string, id: string) {
    const now = this.#now();
    if (this.#store.isCallbackVerified(agentId, url, now)) return;
    const challenge = randomBytes(24).toString("base64url");
    const body = JSON.stringify({ type: "verification", challenge });
    const messageId = `msg_verify_${randomBytes(12).toString("hex")}`;
    let answer: { status: number; body: string };
    try {
      answer = await this.#post(
        url,
        body,
        buildWebhookHeaders(
          url,
          secret,
          messageId,
          id,
          body,
          Math.floor(this.#now() / 1000),
        ),
      );
    } catch (error) {
      if (error instanceof HabEventError) throw error;
      throw callbackFailed("timeout");
    }
    let echoed: unknown;
    try {
      echoed = (JSON.parse(answer.body) as { challenge?: unknown }).challenge;
    } catch {
      echoed = undefined;
    }
    if (
      answer.status < 200 ||
      answer.status > 299 ||
      typeof echoed !== "string" ||
      echoed.length !== challenge.length ||
      !timingSafeEqual(Buffer.from(echoed), Buffer.from(challenge))
    )
      throw callbackFailed("challenge_failed");
    this.#store.markCallbackVerified(agentId, url, now + 86_400_000);
  }

  /**
   * Apply the operator-registered doorbells (ADR-029): add or update these, remove the
   * ones no longer listed. A new doorbell starts after the mail already waiting, so a
   * restart or a new entry does not ring for old messages.
   */
  configureStatic(doorbells: readonly StaticDoorbell[]) {
    this.#store.applyStaticDoorbells(doorbells, this.#now(), (agentId) => {
      let cursor: Arrival | null = null;
      for (;;) {
        const page = this.#source.arrivals(agentId, cursor, 50);
        if (!page.length) break;
        cursor = page[page.length - 1];
      }
      return cursor;
    });
  }

  /** Operator doorbells registered with `hab:admin doorbell add` (ADR-029, plan 3). */
  registeredDoorbells(): RegisteredDoorbell[] {
    return this.#store.registeredDoorbells();
  }

  /** Active subscriptions, without secrets (for operators and tests). */
  subscriptions() {
    return this.#store.listActiveSubscriptions();
  }

  /**
   * One pass: refresh operator doorbells, settle lifetimes, fire due rerings, and send
   * one event per new unread message per subscription (oldest first).
   */
  async dispatch() {
    try {
      const doorbells = this.#doorbells?.();
      if (doorbells) {
        const key = createHash("sha256")
          .update(JSON.stringify(doorbells))
          .digest("hex");
        // Remembered only once applied, so a failure is retried on the next pass.
        if (key !== this.#doorbellsApplied) {
          this.configureStatic(doorbells);
          this.#doorbellsApplied = key;
        }
      }
    } catch {
      // A set that cannot be applied now keeps the previous one; the next pass retries.
    }
    this.#settle();
    if (this.#rering) await this.#ringAgain();
    for (const row of this.#store.dueSubscriptions(this.#now()))
      await this.#dispatchOne(row);
  }

  /**
   * Whether the subscription's last accepted doorbell still covers newer mail (ADR-030): it
   * is younger than `unanswered_after_ms` and its message is still unread.
   */
  #isQuiet(row: SubscriptionRow): boolean {
    if (!this.#quiet || !this.#source.unread) return false;
    const now = this.#now();
    // A ring again that is already due (one pass rings at most ten) goes first: ringing new
    // mail now would put two accepted doorbells one poll apart.
    if (this.#rering && this.#store.hasDueRering(row.id, now)) return true;
    const last = this.#store.getQuiet(row.id);
    if (!last || now - last.rang_at >= this.#unansweredAfter) return false;
    return this.#source.unread(row.agent_id, {
      sender_id: last.sender_id,
      message_id: last.message_id,
    });
  }

  async #dispatchOne(row: SubscriptionRow) {
    const address = this.#source.addressOf(row.agent_id);
    if (!address) {
      this.#store.deleteSubscription(row.id);
      return;
    }
    let cursor = row.cursor ? (JSON.parse(row.cursor) as Arrival) : null;
    let failures = row.failures;
    for (let sent = 0; sent < 10; sent++) {
      // Re-read before every POST: an unsubscribe, expiry or refreshed secret during an
      // earlier await must take effect before the next delivery.
      const current = this.#store.getLiveUnpaused(row.id, this.#now());
      if (!current) return;
      row = current;
      const [arrival] = this.#source.arrivals(row.agent_id, cursor, 1);
      if (!arrival) break;
      const key = JSON.stringify([arrival.sender_id, arrival.message_id]);
      if (row.failing !== key) failures = 0;
      // Held, not skipped: the cursor stays, so the mail is rung after the quiet if it is
      // still unread then, and never if it was read.
      if (row.failing !== key && this.#isQuiet(row)) return;
      const status = await this.#ring(row, address, arrival, null);
      if (status === 410) {
        this.#store.endSubscription(row.id, row.agent_id, "gone", this.#now());
        return;
      }
      if (status === SESSION_GONE) {
        // Not deliverable to that session; move on without retrying this message, but
        // ring the next one on a later pass, not right after the same answer.
        cursor = arrival;
        failures = 0;
        this.#store.saveDeliveryState(row.id, cursor, 0, null, 0);
        return;
      }
      const delivered = status >= 200 && status <= 299;
      if (delivered && this.#rering && this.#source.unread)
        this.#store.scheduleRering(
          row.id,
          arrival,
          this.#now() + this.#unansweredAfter,
        );
      if (delivered || status === 413 || failures + 1 >= MAX_ATTEMPTS) {
        cursor = arrival;
        failures = 0;
        this.#store.saveDeliveryState(row.id, cursor, 0, null, 0);
        continue;
      }
      failures += 1;
      this.#store.saveDeliveryState(
        row.id,
        cursor,
        failures,
        key,
        this.#now() + Math.min(300_000, 2000 * 2 ** failures),
      );
      return;
    }
  }

  /**
   * POST one doorbell and remember how it was answered (0: no answer). A ring again for
   * the same message has its own eventId (`variant`), so a deduplicating subscriber still
   * sees it.
   */
  async #ring(
    row: SubscriptionRow,
    address: string,
    arrival: Arrival,
    variant: "again" | null,
  ) {
    const eventId =
      "evt_" +
      createHash("sha256")
        .update(
          JSON.stringify([
            row.id,
            arrival.sender_id,
            arrival.message_id,
            ...(variant ? [variant] : []),
          ]),
        )
        .digest("hex")
        .slice(0, 32);
    const arrived = new Date(arrival.accepted_at).toISOString();
    const session = this.#source.sessionOf?.(row.agent_id);
    const body = JSON.stringify({
      eventId,
      name: HAB_EVENT_NAME,
      timestamp: arrived,
      data: {
        to: address,
        ...(session === undefined ? {} : { session }),
        arrived_at: arrived,
      },
      cursor: null,
    });
    let status = 0;
    let answer = "";
    try {
      const response = await this.#post(
        row.url,
        body,
        buildWebhookHeaders(
          row.url,
          row.secret,
          eventId,
          row.id,
          body,
          Math.floor(this.#now() / 1000),
        ),
      );
      status = response.status;
      answer = response.body;
    } catch {
      status = 0;
    }
    const at = this.#now();
    this.#store.recordRing(row.agent_id, status, at);
    // ADR-032: the product says the session behind this address has ended. Only this
    // exact answer counts; no answer, 5xx and other refusals never make an address absent.
    if (status === 410 && sessionReason(answer) === "session_gone") {
      this.#store.noteGone(
        row.agent_id,
        this.#now(),
        this.#absentSpacing,
        this.#absentAfter,
      );
      return SESSION_GONE;
    }
    const accepted = status >= 200 && status <= 299;
    const unconfirmed =
      status === 200 && sessionReason(answer) === "session_unconfirmed";
    if (accepted && !unconfirmed) this.#store.notePresent(row.agent_id);
    if (accepted) {
      // The first doorbell a subscriber accepted for each message: a later ring (again, or
      // for newer mail) must not hide that this one went unanswered.
      this.#store.recordAccepted(
        row.agent_id,
        arrival.sender_id,
        arrival.message_id,
        at,
      );
      this.#store.recordQuiet(
        row.id,
        arrival.sender_id,
        arrival.message_id,
        at,
      );
    }
    return status;
  }

  /**
   * Ring once more for each message still unread `unanswered_after_ms` after its doorbell was
   * accepted (ADR-027). One extra ring per message and subscription, never retried.
   */
  async #ringAgain() {
    for (const dueRow of this.#store.dueRerings(this.#now())) {
      this.#store.deleteRering(
        dueRow.subscription_id,
        dueRow.sender_id,
        dueRow.message_id,
      );
      const row = this.#store.getLive(dueRow.subscription_id, this.#now());
      if (!row) continue;
      const address = this.#source.addressOf(row.agent_id);
      if (
        !address ||
        !this.#source.unread?.(row.agent_id, {
          sender_id: dueRow.sender_id,
          message_id: dueRow.message_id,
        })
      )
        continue;
      if ((await this.#ring(row, address, dueRow, "again")) === 410)
        this.#store.endSubscription(row.id, row.agent_id, "gone", this.#now());
    }
  }

  /** ADR-032: whether the product reported this agent's session as ended. */
  isAbsentAgent(agentId: string): boolean {
    return this.#store.isAbsentAgent(agentId);
  }

  /** The same, by the address (operators and tests). */
  isAbsent(address: string): boolean {
    for (const agentId of this.#store.absentAgentIds())
      if (this.#source.addressOf(agentId) === address) return true;
    return false;
  }

  /**
   * ADR-034: what HAB observed about an address, for hab_discover. Read-only, never
   * throws: a store that cannot be read leaves the address `not_observed`.
   */
  presence(agentId: string, receive: PresenceReceive | null): Presence {
    return deriveAgentPresence(this.#store.raw, agentId, receive, this.#now());
  }

  /**
   * ADR-032: the recipient read its own inbox (hab_inbox, or the notifier's hab_peek), so
   * its session is there again.
   */
  noteRecipientRead(context: unknown) {
    try {
      this.#store.notePresent(this.#source.eventRecipient(context).agent_id);
    } catch {
      // A read that cannot be recorded is still a read.
    }
  }

  /**
   * ADR-032: the recipient read its own inbox now. `hab:admin status` compares this with
   * the product's polling interval (`poll_overdue`). Never fails the read it follows.
   */
  noteInboxRead(context: unknown) {
    try {
      this.#store.noteInboxRead(
        this.#source.eventRecipient(context).agent_id,
        this.#now(),
      );
    } catch {
      // A read that cannot be recorded is still a read.
    }
  }

  /**
   * The verified caller's unread mail and whether its doorbell went unanswered, for the
   * caller's own tool results (ADR-027).
   */
  reminder(
    context: unknown,
    unread: readonly Arrival[],
    reading: boolean,
  ): InboxReminder | null {
    let agentId: string;
    try {
      agentId = this.#source.eventRecipient(context).agent_id;
    } catch {
      return null;
    }
    return buildInboxReminder(
      this.#store,
      agentId,
      unread,
      reading,
      this.#now(),
      this.#unansweredAfter,
    );
  }

  start() {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      // Every tick counts as alive, also while a slow pass runs, so only a stopped
      // process or a sleeping machine looks like an outage.
      try {
        this.#settle();
      } catch {
        // The next tick tries again.
      }
      if (this.#running) return;
      this.#running = this.dispatch()
        .catch(() => {})
        .finally(() => {
          this.#running = undefined;
        });
    }, this.#pollMs);
    this.#timer.unref?.();
  }

  async close() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#running;
    this.#store.close();
  }
}
