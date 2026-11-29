/**
 * The arrival notifier's contract (ADR-021). HAB owns everything that is the same for every
 * agent: finding new mail without reading it (hab_peek), the texts, the user's decision and
 * the guard against acting twice. Each agent product supplies one small adapter, an
 * `AgentScreen`: where the notice appears and how its own existing session takes the
 * request after the user chose 対応する.
 */
import { z } from "zod";
import type { AgentBinding } from "./binding.ts";
import { INCOMING_CHOICES } from "../messaging/incoming-notice.ts";
import type { IncomingChoice } from "../messaging/incoming-notice.ts";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$(?![\s\S])/);
const time = z.string().refine((value) => Number.isFinite(Date.parse(value)));

/** The facts an adapter draws its own card from (ADR-026, version 1); no body. */
export const presentationSchema = z.object({
  version: z.literal(1),
  heading: z.string().min(1).max(4096),
  sender: z.object({
    address: z.string().max(2048).nullable(),
    label: z.string().min(1).max(2048),
  }),
  kind: z.string().max(256),
  kind_label: z.string().max(256),
  is_reply: z.boolean(),
  in_reply_to: z.string().max(2048).nullable(),
  sent_at: time.nullable(),
  reply_by: time,
  choices: z
    .array(
      z.object({
        choice: z.enum(["accept", "later", "decline"]),
        label: z.string().min(1).max(128),
      }),
    )
    .min(1)
    .max(3),
  body_untrusted: z.literal(true),
  body_note: z.string().min(1).max(1024),
  hidden_data_parts: z.number().int().min(0),
});
export type Presentation = z.infer<typeof presentationSchema>;

/** One unread message as hab_peek returns it. */
export const peekedMessageSchema = z.object({
  message_id: id,
  /** The sender's immutable ID; (sender_id, message_id) names one message. */
  sender_id: id,
  from: z.string().nullable(),
  kind: z.string(),
  thread_id: z.string(),
  in_reply_to: z.string().nullable(),
  sent_at: time,
  expires_at: time,
  /** Shown to the user as soon as the message arrives. */
  display: z.string().min(1),
  /** Given to the user's own session only after they chose 対応する (or 会話に渡す). */
  handoff_prompt: z.string().min(1),
  /**
   * What the user may choose, in display order. A reply to the user's own message offers
   * only accept (会話に渡す) and later. Absent from an older host: all three.
   */
  choices: z
    .array(
      z.object({
        choice: z.enum(["accept", "later", "decline"]),
        label: z.string().min(1),
      }),
    )
    .min(1)
    .optional(),
  /** The body as the sender wrote it. Absent from a host before ADR-026. */
  text: z.string().optional(),
  /**
   * What an adapter draws its own card from (ADR-026). Absent from an older host; one this
   * notifier does not understand is dropped, and the adapter shows `display` instead.
   */
  presentation: presentationSchema.optional().catch(undefined),
});
export type PeekedMessage = z.infer<typeof peekedMessageSchema>;
export const peekResultSchema = z.object({
  messages: z.array(peekedMessageSchema),
  next_cursor: z.string().nullable(),
  waited_secs: z.number().optional(),
});
export interface PeekPage {
  messages: PeekedMessage[];
  /** Pass as `after` for the next page; null when nothing follows. */
  next_cursor: string | null;
  waited_secs?: number;
}
export interface PeekOptions {
  /** Optional (ADR-039): hold the request up to this many seconds for new unread mail. */
  wait_secs?: number;
  signal?: AbortSignal;
}

/** What the notifier needs from HAB, with the recipient's own credential. */
export interface NotifierHab {
  /** One page of unread messages, left unread, after the given cursor. */
  peek(limit: number, after?: string, options?: PeekOptions): Promise<PeekPage>;
  /**
   * Marks one message read once the user decided on it (hab_mark_read), named by sender
   * and ID: two senders may use the same message_id. False when HAB no longer offers it to
   * this recipient (expired, past the 7-day re-read window, or the sender's permission was
   * withdrawn): then nothing may be handed off.
   */
  markRead(messageId: string, senderId: string): Promise<boolean>;
}

/**
 * How the user's own session took the request:
 * - `started`: the session accepted it and began working on it.
 * - `queued`: the product took it into the session's input, but did not confirm a start.
 * - `unsupported`: the product has no official way into that session. Never fall back to
 *   another session or a CLI run under the same address.
 */
export type HandoffResult = "started" | "queued" | "unsupported";

/** Publication is not evidence of rendering. Only a product render acknowledgement may say displayed. */
export type PublicationResult = "published" | "displayed";
export interface ScreenCapabilities {
  publication: "file" | "product";
  /** Whether the adapter can obtain a product render acknowledgement. */
  display_acknowledgement: boolean;
  handoff: "unsupported" | "bound-session";
}

/** The per-agent adapter. Both calls address the one session this notifier is bound to. */
export interface AgentScreen {
  /** A label for logs and the decision record, such as `hermes-desktop:<session>`. */
  readonly target: string;
  readonly capabilities?: ScreenCapabilities;
  readonly binding?: AgentBinding;
  /** Publishes without model work. Legacy void means no display evidence, not displayed. */
  show(message: PeekedMessage): Promise<PublicationResult | void>;
  /**
   * Optional: checked after 対応する but before HAB is told the message was read.
   * `unsupported` means `handoff` could never take this request (for example it is too
   * large): nothing is handed off and the message stays unread, so hab_inbox can still read it.
   */
  precheck?(message: PeekedMessage): "unsupported" | undefined;
  /** Gives the user-approved request to that session. */
  handoff(message: PeekedMessage): Promise<HandoffResult>;
  /** Optional: tells the user what happened after a decision (for example `unsupported`). */
  report?(message: PeekedMessage, state: NoticeState): Promise<void>;
}

/**
 * Where one message stands:
 * - `shown`: legacy name for successful publication, waiting for a choice (still unread in HAB).
 *   It is NOT proof that a product rendered the notice or the user saw it.
 * - `later`: the user chose あとで; it stays unread and can be shown again.
 * - `declining`: the user chose 対応しない and it is being marked read. If HAB could not be
 *   told, or the notifier stopped here, a later check retries the (idempotent) mark-read.
 * - `declined`: the user chose 対応しない; marked read, nothing started.
 * - `accepting`: the user chose 対応する and the handoff is under way.
 * - `accept_waiting`: the user chose 対応する, but HAB could not be told yet (for example
 *   while the agent's token waits to be refreshed). The choice is kept: every check tries
 *   again and then hands off, until the reply deadline.
 * - `started` / `queued` / `unsupported`: the handoff result (marked read). An
 *   `unsupported` from the screen's `precheck` is not marked read.
 * - `unknown`: the handoff failed or timed out and may or may not have reached the session.
 *   It is never retried automatically, so the request cannot run twice.
 * - `expired`: the reply deadline passed before a decision.
 */
export type NoticeState =
  | "showing"
  | "shown"
  | "later"
  | "declining"
  | "declined"
  | "accepting"
  | "accept_waiting"
  | "started"
  | "queued"
  | "unsupported"
  | "unknown"
  | "unavailable"
  | "expired";

export interface NoticeRecord {
  /** Monotonic version of mutable state, never a wall-clock ordering token. */
  revision: number;
  message_id: string;
  sender_id: string;
  target: string;
  state: NoticeState;
  from: string | null;
  expires_at: string;
  shown_at: string;
  decided_at: string | null;
  message: PeekedMessage;
}

export type { IncomingChoice };

/** The choices offered for one message, defaulting to the three of an older host. */
export function choicesOf(message: {
  choices?: { choice: IncomingChoice; label: string }[];
}): { choice: IncomingChoice; label: string }[] {
  return (message.choices ?? INCOMING_CHOICES).map((item) => ({ ...item }));
}
