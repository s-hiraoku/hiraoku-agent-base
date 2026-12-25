import { MessagingError } from "../messaging/delivery-service.ts";
import type {
  Authorization,
  DeliveryService,
  InboxHistoryCursor,
} from "../messaging/delivery-service.ts";
import type { SQLiteHabRegistry } from "../hab/sqlite-registry.ts";
import type { HabDirectory } from "../hab/directory.ts";
import type { SqliteDelivery } from "../delivery/sqlite-delivery.ts";
import { InboxArrivals } from "../hab/inbox-wait.ts";
import type { PresenceObserver } from "../hab/presence.ts";

/** HAB composition: the Registry authorizes each operation and the SQLite store delivers. Public operations stay synchronous. */
export class HabDeliveryService implements DeliveryService, HabDirectory {
  readonly #registry: SQLiteHabRegistry;
  readonly #backend: SqliteDelivery;
  readonly #assertCurrent: () => void;
  /** Wakes a waiting hab_inbox when a message for its agent is accepted (ADR-028). */
  readonly inboxWaits = new InboxArrivals();
  constructor(
    registry: SQLiteHabRegistry,
    backend: SqliteDelivery,
    assertCurrent: () => void = () => {},
  ) {
    this.#registry = registry;
    this.#backend = backend;
    this.#assertCurrent = assertCurrent;
    this.#assertCurrent();
  }
  #run<T>(
    context: unknown,
    operation: "submit" | "status" | "poll" | "ack",
    action: (authorization: Authorization) => T,
  ): T {
    this.#assertCurrent();
    return this.#registry.withAuthorization(
      context,
      operation,
      (authorization, agentId) => {
        this.#assertCurrent();
        if (authorization.authorize(context, operation)?.agent_id !== agentId)
          throw new MessagingError("forbidden");
        return action(authorization);
      },
    );
  }
  submit(context: unknown, input: unknown) {
    const receipt = this.#run(context, "submit", (authorization) =>
      this.#backend.admitWithAuthorization(context, input, authorization),
    );
    this.inboxWaits.notify(receipt.recipient_id);
    return receipt;
  }
  status(context: unknown, messageId: string) {
    return this.#run(context, "status", (authorization) =>
      this.#backend.statusWithAuthorization(context, messageId, authorization),
    );
  }
  poll(context: unknown) {
    return this.#run(context, "poll", (authorization) =>
      this.#backend.pollWithAuthorization(context, authorization),
    );
  }
  ack(context: unknown, input: unknown) {
    return this.#run(context, "ack", (authorization) =>
      this.#backend.ackWithAuthorization(context, input, authorization),
    );
  }
  /** Whether the host has a `files` section (ADR-041). */
  get filesEnabled() {
    return this.#backend.filesEnabled;
  }
  /** One file of a received message, read under `poll`; it stays unread. */
  file(
    context: unknown,
    input: { sender_id: string; message_id: string; position: number },
  ) {
    return this.#run(context, "poll", (authorization) =>
      this.#backend.readFileWithAuthorization(context, input, authorization),
    );
  }
  /** Reads the caller's host inbox under `poll`. Ordinary inbox reads ACK unread messages. */
  inbox(
    context: unknown,
    options: {
      limit: number;
      include_read: boolean;
      message_id?: string;
      sender_id?: string;
      max_bytes?: number;
      peek?: boolean;
      history?: { before?: InboxHistoryCursor };
      after?: { accepted_at: number; sender_id: string; message_id: string };
    },
  ) {
    return this.#run(context, "poll", (authorization) => {
      const messages = this.#backend.readInboxWithAuthorization(
        context,
        authorization,
        options,
      );
      const addresses = this.#registry.addressesOf(
        messages.map((message) => message.sender_id),
      );
      return messages.map((message) => ({
        ...message,
        from: addresses.get(message.sender_id) ?? null,
      }));
    });
  }
  /**
   * The caller's unread messages, left unread (ADR-021): the arrival notifier shows them to
   * the user before anything reads them. Runs under `poll`, like reading the inbox.
   */
  peek(
    context: unknown,
    options: {
      limit: number;
      max_bytes?: number;
      after?: { accepted_at: number; sender_id: string; message_id: string };
    },
  ) {
    return this.inbox(context, { ...options, include_read: false, peek: true });
  }
  /**
   * Marks one received message read, named by sender and ID (ADR-021): the arrival
   * notifier calls it after the user chose. Returns whether the message is known within
   * the 7-day re-read window (already read counts). Runs under `poll`, like the inbox.
   */
  markRead(context: unknown, key: { sender_id: string; message_id: string }) {
    return (
      this.inbox(context, {
        limit: 1,
        include_read: false,
        message_id: key.message_id,
        sender_id: key.sender_id,
      }).length === 1
    );
  }
  /** A message the caller received, for building a reply. Runs under `submit`. */
  received(context: unknown, messageId: string) {
    return this.#run(context, "submit", (authorization) => {
      const message = this.#backend.receivedWithAuthorization(
        context,
        messageId,
        authorization,
      );
      return {
        ...message,
        from:
          this.#registry
            .addressesOf([message.sender_id])
            .get(message.sender_id) ?? null,
      };
    });
  }
  /**
   * Reads the message being answered and submits the reply built from it, under one
   * `submit` authorization (one authorization record per reply).
   */
  reply(
    context: unknown,
    messageId: string,
    build: (original: ReturnType<HabDeliveryService["received"]>) => unknown,
  ) {
    const result = this.#run(context, "submit", (authorization) => {
      const message = this.#backend.receivedWithAuthorization(
        context,
        messageId,
        authorization,
      );
      const original = {
        ...message,
        from:
          this.#registry
            .addressesOf([message.sender_id])
            .get(message.sender_id) ?? null,
      };
      return {
        original,
        receipt: this.#backend.admitWithAuthorization(
          context,
          build(original),
          authorization,
        ),
      };
    });
    this.inboxWaits.notify(result.receipt.recipient_id);
    return result;
  }
  /** The sender's receipt with the recipient's current address. Runs under `status`. */
  statusWithAddress(context: unknown, messageId: string) {
    return this.#run(context, "status", (authorization) => {
      const receipt = this.#backend.statusWithAuthorization(
        context,
        messageId,
        authorization,
      );
      return {
        ...receipt,
        to:
          this.#registry
            .addressesOf([receipt.recipient_id])
            .get(receipt.recipient_id) ?? null,
        ...this.#backend.repliesWithAuthorization(
          context,
          messageId,
          authorization,
        ),
      };
    });
  }
  /**
   * Who the verified caller receives as, for an event subscription (ADR-022). Runs under
   * `poll`, the right that reads the inbox the events point to.
   */
  eventRecipient(context: unknown): { agent_id: string; address: string } {
    return this.#run(context, "poll", (authorization) => {
      const agentId = authorization.authorize(context, "poll")?.agent_id;
      const address = agentId
        ? this.#registry.addressesOf([agentId]).get(agentId)
        : undefined;
      if (!agentId || !address) throw new MessagingError("forbidden");
      return { agent_id: agentId, address };
    });
  }
  /** Keys of unread messages after a cursor, for the event dispatcher (ADR-022). */
  arrivals(
    agentId: string,
    after: {
      accepted_at: number;
      sender_id: string;
      message_id: string;
    } | null,
    limit: number,
  ) {
    this.#assertCurrent();
    return this.#backend.arrivalsInternal(agentId, after, limit);
  }
  /** Whether one message still waits unread, for the unanswered doorbell (ADR-027). */
  unread(
    agentId: string,
    key: { sender_id: string; message_id: string },
  ): boolean {
    this.#assertCurrent();
    return this.#backend.unreadInternal(agentId, key.sender_id, key.message_id);
  }
  /** The agent registered at an address, for operator-configured doorbells (ADR-029). */
  agentIdOf(address: string): string | undefined {
    this.#assertCurrent();
    return this.#registry.agentIdOf(address);
  }
  /** The current address of a subscribed recipient, or undefined once it is gone. */
  addressOf(agentId: string): string | undefined {
    this.#assertCurrent();
    return this.#registry.addressesOf([agentId]).get(agentId);
  }
  /** The session the doorbell names for the receiving product (ADR-032). */
  sessionOf(agentId: string): string | undefined {
    this.#assertCurrent();
    return this.#registry.sessionOf(agentId);
  }
  get textLimit() {
    return this.#backend.textLimit;
  }
  get discoveryEnabled() {
    return this.#registry.discoveryEnabled;
  }
  discover(context: unknown, input: unknown, observe?: PresenceObserver) {
    this.#assertCurrent();
    return this.#registry.discover(context, input, observe);
  }
  selectAddress(context: unknown, address: string, expectedAgentId?: string) {
    this.#assertCurrent();
    return this.#registry.selectAddress(context, address, expectedAgentId);
  }
  resolve(context: unknown, address: string) {
    this.#assertCurrent();
    return this.#registry.resolve(context, address);
  }
}
