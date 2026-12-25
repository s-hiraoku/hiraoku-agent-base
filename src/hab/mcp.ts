/**
 * HAB MCP catalogs. The agent catalog (hab_send, hab_reply, hab_inbox, hab_status and
 * hab_discover) is what agents connect to. The delivery catalog (hab_submit, hab_status,
 * hab_poll, hab_ack, hab_resolve, hab_peek and hab_discover) is for the SDK, the receive
 * service and the arrival notifier (ADR-021).
 */
import { McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  createDeliveryMcpServer,
  executeDeliveryMcpOperation,
  deliveryMcpSchemas,
} from "../host/mcp/server.ts";
import { publishedInputSchema } from "../host/mcp/published-schema.ts";
import type { AuditFile } from "../security.ts";
import type {
  DeliveryContextResolver,
  DeliveryMcpGate,
} from "../host/mcp/server.ts";
import type { DeliveryService } from "../messaging/delivery-service.ts";
import { MessagingError } from "../messaging/delivery-service.ts";
import { parseHabResolveInput, parseHabResolution } from "./directory.ts";
import type { HabDirectory } from "./directory.ts";
import { habDiscoverySchema } from "./discovery.ts";
import type { HabDiscoveryService } from "./discovery.ts";
import type {
  Presence,
  PresenceObserver,
  PresenceReceive,
} from "./presence.ts";
import { HAB_ADDRESS_PATTERN, parseHabAddress } from "./registry.ts";
import { HabEventError, habEventParamSchemas } from "./events.ts";
import type { HabEvents } from "./events.ts";
import {
  HAB_AGENT_INSTRUCTIONS,
  fileContent,
  habAgentDescriptions,
  habAgentSchemas,
  habFileSchema,
  habFileSendSchemas,
  habFileTexts,
  inboxEntry,
  runHabAgentTool,
} from "./agent-tools.ts";
import type { HabAgentService, HabAgentTool } from "./agent-tools.ts";
import type { InboxMessage } from "../messaging/delivery-service.ts";
import type { InboxArrivals } from "./inbox-wait.ts";
import {
  formatHandoffPrompt,
  formatIncomingDisplay,
  incomingChoices,
} from "../messaging/incoming-notice.ts";
import {
  HAB_INBOX_APP_HTML,
  HAB_INBOX_APP_URI,
  HAB_INBOX_APP_LEGACY_URIS,
  HAB_INBOX_FILES_APP_HTML,
  HAB_INBOX_FILES_APP_URI,
  MCP_APP_MIME_TYPE,
  habInboxAppResourceMeta,
  habInboxAppToolMeta,
  habInboxFilesAppToolMeta,
} from "./inbox-app.ts";
/** Which tools one MCP endpoint offers; host code chooses it, never the caller. */
export type HabMcpCatalog = "agent" | "delivery";
export type HabMcpService = DeliveryService &
  HabDiscoveryService &
  HabDirectory & {
    /** ADR-041: the host has `files`, so the agent catalog offers hab_file. */
    readonly filesEnabled?: boolean;
    selectAddress?(
      context: unknown,
      address: string,
      expectedAgentId?: string,
    ): unknown;
    /** Unread messages left unread, for the arrival notifier (ADR-021). */
    peek?(
      context: unknown,
      options: {
        limit: number;
        max_bytes?: number;
        after?: { accepted_at: number; sender_id: string; message_id: string };
      },
    ): (InboxMessage & { from: string | null })[];
    /** Marks one received message read by (sender_id, message_id) (ADR-021). */
    markRead?(
      context: unknown,
      key: { sender_id: string; message_id: string },
    ): boolean;
  };
const asAddress = z
  .string()
  .max(101)
  .regex(new RegExp(HAB_ADDRESS_PATTERN))
  .describe(
    "Your local HAB name within the authenticated group, not the recipient. Omit only for an unambiguous single address.",
  )
  .optional();
const selection = {
  as_address: asAddress,
  expected_agent_id: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$(?![\s\S])/)
    .describe(
      "Optional immutable local ID check paired with as_address; not authentication.",
    )
    .optional(),
};
export const habMcpSchemas = Object.freeze({
  hab_submit: deliveryMcpSchemas.hab_submit.extend(selection),
  hab_status: deliveryMcpSchemas.hab_status.extend(selection),
  hab_poll: deliveryMcpSchemas.hab_poll.extend(selection),
  hab_ack: deliveryMcpSchemas.hab_ack.extend(selection),
  hab_resolve: z.strictObject({
    ...selection,
    address: z.string().max(101).regex(new RegExp(HAB_ADDRESS_PATTERN)),
  }),
  hab_peek: z.strictObject({
    ...selection,
    limit: z
      .number()
      .describe("How many unread messages to return, 1 to 50. Default 10.")
      .optional(),
    after: z
      .string()
      .max(512)
      .describe(
        "Optional. The next_cursor of the previous page, to continue past messages already returned.",
      )
      .optional(),
    wait_secs: z
      .number()
      .describe(
        "Optional (ADR-039): wait up to this many seconds (0 to 60) for new unread mail past `after` when there is none. Returns at once when unread mail is already present or as soon as new mail arrives.",
      )
      .optional(),
  }),
  hab_mark_read: z.strictObject({
    ...selection,
    sender_id: z
      .string()
      .max(128)
      .describe(
        "The sender_id of the message, exactly as hab_peek returned it.",
      ),
    message_id: z
      .string()
      .max(128)
      .describe(
        "The message_id of the message, exactly as hab_peek returned it.",
      ),
  }),
});
/** hab_peek page cursor: the last returned message's place in inbox order. */
function peekCursor(message: InboxMessage) {
  return Buffer.from(
    JSON.stringify([
      Date.parse(message.received_at),
      message.sender_id,
      message.message_id,
    ]),
  ).toString("base64url");
}
function parsePeekCursor(value: string) {
  try {
    const [accepted_at, sender_id, message_id] = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as unknown[];
    if (
      Number.isSafeInteger(accepted_at) &&
      typeof sender_id === "string" &&
      typeof message_id === "string"
    )
      return { accepted_at: accepted_at as number, sender_id, message_id };
  } catch {
    // Falls through to the refusal below.
  }
  throw new MessagingError("invalid_request", {
    details: { field: "after", expected: "next_cursor from hab_peek" },
  });
}
export const habAgentMcpSchemas = Object.freeze({
  hab_send: habAgentSchemas.hab_send.extend(selection),
  hab_reply: habAgentSchemas.hab_reply.extend(selection),
  hab_inbox: habAgentSchemas.hab_inbox.extend(selection),
  hab_status: habAgentSchemas.hab_status.extend(selection),
});
const fileMcpSchemas = Object.freeze({
  ...habAgentMcpSchemas,
  hab_send: habFileSendSchemas.hab_send.extend(selection),
  hab_reply: habFileSendSchemas.hab_reply.extend(selection),
  hab_file: habFileSchema.extend(selection),
});
/** The input schemas of a catalog's address-selecting tools. */
export function habCatalogSchemas(
  catalog: HabMcpCatalog,
  /** The host has `files` (ADR-041). */
  files = false,
): Readonly<Record<string, z.ZodType>> {
  if (catalog !== "agent") return habMcpSchemas;
  return files ? fileMcpSchemas : habAgentMcpSchemas;
}
/** Address-selection v1 is a HAB transport field, never a credential or core sender_id. */
export function prepareHabInvocation(
  service: HabMcpService,
  context: unknown,
  tool: string,
  input: unknown,
  catalog: HabMcpCatalog = "delivery",
) {
  const schemas = habCatalogSchemas(catalog, service.filesEnabled === true);
  if (!Object.hasOwn(schemas, tool)) throw new MessagingError("forbidden");
  const result = schemas[tool].safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new MessagingError("invalid_request", {
      details: { field: issue?.path.map(String).join(".") || "arguments" },
    });
  }
  const parsed = result.data as Record<string, unknown> & {
    as_address?: string;
    expected_agent_id?: string;
  };
  const {
    as_address: address,
    expected_agent_id: expectedAgentId,
    ...payload
  } = parsed;
  if (address === undefined) {
    if (expectedAgentId !== undefined)
      throw new MessagingError("invalid_request", {
        details: { field: "expected_agent_id", requires: "as_address" },
      });
    return { context, input: payload };
  }
  if (typeof service.selectAddress !== "function")
    throw new MessagingError("forbidden");
  return {
    context: service.selectAddress(context, address, expectedAgentId),
    input: payload,
  };
}
/** ADR-032: whether the product reported a recipient's session as ended. */
export interface RecipientAbsence {
  isAbsentAgent(agentId: string): boolean;
  /**
   * The verified caller read its own inbox (hab_inbox or hab_peek): its session is there,
   * so it is no longer absent. Never fails the read it follows.
   */
  noteRecipientRead(context: unknown): void;
  /** ADR-032: the caller read its inbox with hab_inbox (for poll_overdue and presence). */
  noteInboxRead?(context: unknown): void;
  /** ADR-034: what HAB observed about an address, shown as its hab_discover presence. */
  presence?(agentId: string, receive: PresenceReceive | null): Presence;
}
export function createHabMcpServer(
  service: HabMcpService,
  resolveContext: DeliveryContextResolver = () => null,
  gate?: DeliveryMcpGate,
  oauthScopes?: readonly string[],
  catalog: HabMcpCatalog = "delivery",
  /** The transport's response limit; hab_inbox reads no more than fits in it. */
  maxResponseBytes?: number,
  /** MCP events for new mail (ADR-022); only the agent catalog offers them. */
  events?: HabEvents,
  /**
   * ADR-032: recipients whose product said the session ended. Every agent endpoint
   * applies it, also the loopback one that offers no events (defaults to `events`).
   */
  absence: RecipientAbsence | undefined = events,
) {
  if (typeof service?.resolve !== "function")
    throw new MessagingError("invalid_hab_mcp_service");
  const security = oauthScopes
    ? {
        _meta: {
          securitySchemes: [{ type: "oauth2", scopes: [...oauthScopes] }],
        },
      }
    : {};
  const server =
    catalog === "agent"
      ? createAgentServer(
          service,
          resolveContext,
          gate,
          security,
          maxResponseBytes,
          events,
          absence,
        )
      : createDeliveryServer(
          service,
          resolveContext,
          gate,
          oauthScopes,
          security,
          maxResponseBytes,
          absence,
        );
  if (events && catalog === "agent")
    registerHabEvents(server, events, resolveContext, gate);
  if (service.discoveryEnabled === true) {
    // ADR-034: presence comes from the same events store as the absence policy.
    const observe: PresenceObserver | undefined =
      typeof absence?.presence === "function"
        ? (agentId, receive) => absence.presence!(agentId, receive)
        : undefined;
    if (typeof service.discover !== "function")
      throw new MessagingError("invalid_hab_mcp_service");
    server.registerTool(
      "hab_discover",
      {
        description:
          "Find agents and addresses you can message, or check which HAB address this connection uses (action `whoami`). Each entry's `presence` is what HAB observed (doorbell, inbox reads, ended session); `available` means a notice should reach it, not that its agent will act. Availability does not reserve or authorize registration.",
        inputSchema: publishedInputSchema(habDiscoverySchema),
        annotations: { readOnlyHint: true, idempotentHint: true },
        ...security,
      },
      (input: unknown) =>
        executeDeliveryMcpOperation(resolveContext, gate, (context) =>
          service.discover!(context, input, observe),
        ),
    );
  }
  return server;
}
/** How often a waiting hab_inbox looks again without a wake, for arrivals by other paths. */
const INBOX_RECHECK_MS = 5000;
/**
 * hab_inbox / hab_peek long-poll wait (ADR-028, ADR-039). With wait_secs and no new mail,
 * hold the request (the transport grants and caps the time), sleep until a message for this
 * agent is accepted, the time is up, a newer wait on the same channel starts, or the request
 * ends, and read again. Every read is the normal authorized tool call; the wake is only a hint.
 */
function inboxWait(
  service: HabMcpService,
  gate: DeliveryMcpGate | undefined,
  input: unknown,
  tool: "hab_inbox" | "hab_peek" = "hab_inbox",
  catalog: HabMcpCatalog = "agent",
) {
  const requested =
    input && typeof input === "object"
      ? (input as { wait_secs?: unknown }).wait_secs
      : undefined;
  if (typeof requested !== "number" || !(requested > 0)) return undefined;
  const hub = (service as { inboxWaits?: InboxArrivals }).inboxWaits;
  const recipient = (
    service as {
      eventRecipient?: (context: unknown) => { agent_id: string };
    }
  ).eventRecipient;
  const channel = tool === "hab_peek" ? "peek" : "inbox";
  let waitedMs = 0;
  let state:
    | { until: number; agent: string; signal: AbortSignal; begun: number }
    | "done"
    | undefined;
  return {
    annotate(output: unknown) {
      return output && typeof output === "object"
        ? {
            ...(output as Record<string, unknown>),
            waited_secs: Math.round(waitedMs / 1000),
          }
        : output;
    },
    async again(verified: unknown, output: Record<string, unknown>) {
      if (state === "done") return false;
      if (Array.isArray(output.messages) && output.messages.length > 0)
        return false;
      if (state === undefined) {
        // Arguments were already checked by the first read; an invalid call never gets here.
        if (!hub || typeof recipient !== "function" || !gate?.hold) {
          state = "done";
          return false;
        }
        const prepared = prepareHabInvocation(
          service,
          verified,
          tool,
          input,
          catalog,
        );
        const agent = recipient.call(service, prepared.context).agent_id;
        let held = gate.hold(Math.min(requested, 60) * 1000);
        // Newest wait wins also at the hold limit: end this agent's older wait and take
        // the hold it gives back once its request finishes.
        if (held.ms <= 0 && hub.supersede(agent, channel))
          for (let i = 0; i < 50 && held.ms <= 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            gate.check();
            held = gate.hold(Math.min(requested, 60) * 1000);
          }
        if (held.ms <= 0) {
          state = "done";
          return false;
        }
        const begun = Date.now();
        state = { until: begun + held.ms, agent, signal: held.signal, begun };
      }
      const current = state;
      const waits = hub!;
      for (;;) {
        const left = current.until - Date.now();
        if (left <= 0) break;
        const wake = await waits.wait(
          current.agent,
          Math.min(left, INBOX_RECHECK_MS),
          current.signal,
          channel,
        );
        if (wake === "aborted") {
          state = "done";
          return false;
        }
        // A newer wait for this agent took over: end empty, without reading, so the
        // newer request (not this possibly abandoned one) receives what arrives.
        if (wake === "superseded") {
          waitedMs = Date.now() - current.begun;
          state = "done";
          return false;
        }
        // "arrived" or a periodic recheck: read again, and keep waiting if still empty.
        waitedMs = Date.now() - current.begun;
        if (Date.now() < current.until) return true;
      }
      waitedMs = Date.now() - current.begun;
      state = "done";
      return true;
    },
  };
}
function createAgentServer(
  service: HabMcpService,
  resolveContext: DeliveryContextResolver,
  gate: DeliveryMcpGate | undefined,
  security: object,
  maxResponseBytes: number | undefined,
  events: HabEvents | undefined,
  absence: RecipientAbsence | undefined,
) {
  const agent = service as unknown as HabAgentService;
  for (const name of [
    "submit",
    "received",
    "inbox",
    "statusWithAddress",
  ] as const)
    if (typeof agent[name] !== "function")
      throw new MessagingError("invalid_hab_mcp_service");
  const files = agent.filesEnabled === true;
  if (files && typeof agent.file !== "function")
    throw new MessagingError("invalid_hab_mcp_service");
  const server = new McpServer(
    { name: "hab", version: "0.2.0" },
    {
      instructions: files
        ? `${HAB_AGENT_INSTRUCTIONS}\n${habFileTexts.instructions}`
        : HAB_AGENT_INSTRUCTIONS,
    },
  );
  server.server.registerCapabilities({ tools: { listChanged: false } });
  // ADR-026: the inbox card for MCP Apps hosts. A static page with no data of its own;
  // hosts without MCP Apps never read it. With `files` the current page is the files one,
  // and the URI used without `files` becomes one more earlier URI that answers with it.
  const card = files
    ? {
        uri: HAB_INBOX_FILES_APP_URI,
        html: HAB_INBOX_FILES_APP_HTML,
        legacy: [...HAB_INBOX_APP_LEGACY_URIS, HAB_INBOX_APP_URI],
        meta: habInboxFilesAppToolMeta,
      }
    : {
        uri: HAB_INBOX_APP_URI,
        html: HAB_INBOX_APP_HTML,
        legacy: HAB_INBOX_APP_LEGACY_URIS,
        meta: habInboxAppToolMeta,
      };
  for (const [name, uri] of [
    ["hab-inbox-card", card.uri],
    ...card.legacy.map(
      (legacy) =>
        [`hab-inbox-card-${legacy.slice("ui://hab/".length)}`, legacy] as const,
    ),
  ] as const)
    server.registerResource(
      name,
      uri,
      {
        title: "HAB 受信箱",
        description: "Draws hab_inbox results as cards.",
        mimeType: MCP_APP_MIME_TYPE,
        _meta: habInboxAppResourceMeta,
      },
      () => ({
        contents: [
          {
            uri,
            mimeType: MCP_APP_MIME_TYPE,
            text: card.html,
            _meta: habInboxAppResourceMeta,
          },
        ],
      }),
    );
  // The card list never changes while the server runs. Left to the SDK, registering a
  // resource advertises `resources.listChanged: true`, and a host on the 2026-07-28 protocol
  // (Claude Duet) then opens `subscriptions/listen` streams that this host refuses, retrying
  // on every connection.
  server.server.registerCapabilities({ resources: { listChanged: false } });
  const securityMeta =
    (security as { _meta?: Record<string, unknown> })._meta ?? {};
  const schemas = files ? fileMcpSchemas : habAgentMcpSchemas;
  const fileNotes: Partial<Record<HabAgentTool, string>> = files
    ? {
        hab_send: habFileTexts.send,
        hab_reply: habFileTexts.send,
        hab_inbox: habFileTexts.inbox,
      }
    : {};
  for (const name of Object.keys(habAgentMcpSchemas)) {
    const tool = name as HabAgentTool;
    server.registerTool(
      tool,
      {
        description: fileNotes[tool]
          ? `${habAgentDescriptions[tool]} ${fileNotes[tool]}`
          : habAgentDescriptions[tool],
        inputSchema: publishedInputSchema(schemas[tool]),
        ...security,
        // Only hab_inbox draws a card; on every tool it would redraw on each call.
        ...(tool === "hab_inbox"
          ? { _meta: { ...securityMeta, ...card.meta } }
          : {}),
        annotations: {
          readOnlyHint: false,
          idempotentHint: tool === "hab_status",
        },
      },
      (input: unknown) => {
        const wait =
          tool === "hab_inbox" ? inboxWait(service, gate, input) : undefined;
        let sentFiles: AuditFile[] = [];
        // After acceptance: a failed audit line keeps the receipt and says so, because
        // an error would invite a second send of an accepted message.
        const warnUnaudited = (output: Record<string, unknown>) => {
          output.audit_warning =
            "The message was accepted; do not send it again. Writing the audit record failed, so tell the HAB operator.";
        };
        return executeDeliveryMcpOperation(
          resolveContext,
          gate,
          (verified) => {
            const prepared = prepareHabInvocation(
              service,
              verified,
              tool,
              input,
              "agent",
            );
            // ADR-032: the product said the recipient's session has ended. Checked only
            // after the caller's own authorized resolution, so an unknown, inactive or
            // blocked recipient keeps answering unknown_address as before.
            if (tool === "hab_send" && absence) {
              const to = (prepared.input as { to?: unknown }).to;
              let address: string | undefined;
              try {
                address = parseHabAddress(String(to)).address;
              } catch {
                address = undefined;
              }
              if (address !== undefined) {
                const { recipient_id } = service.resolve(
                  prepared.context,
                  address,
                ) as { recipient_id: string };
                if (absence.isAbsentAgent(recipient_id))
                  throw new MessagingError("recipient_absent");
              }
            }
            const args = prepared.input as Record<string, unknown>;
            const browsingHistory =
              tool === "hab_inbox" && args.read_history !== undefined;
            const readingInbox = tool === "hab_inbox" && !browsingHistory;
            // Read before the tool runs: a new inbox read marks the mail read (ADR-027).
            const reminder = browsingHistory
              ? null
              : inboxReminder(events, service, prepared.context, readingInbox);
            const result = runHabAgentTool(
              agent,
              prepared.context,
              tool,
              args,
              maxResponseBytes,
              (sent) => {
                sentFiles = sent.map(({ size, media_type, sha256 }) => ({
                  size,
                  media_type,
                  sha256,
                }));
              },
            );
            if (readingInbox) {
              // ADR-034: the loopback endpoint has no events but shares their store, so
              // its reads count for poll_overdue and presence too.
              (events ?? absence)?.noteInboxRead?.(prepared.context);
              absence?.noteRecipientRead(prepared.context);
            }
            const output = reminder
              ? { ...(result as object), inbox_reminder: reminder }
              : result;
            return wait ? wait.annotate(output) : output;
          },
          wait?.again ??
            (async (_verified, output) => {
              try {
                for (const file of sentFiles)
                  await gate?.file?.(file, "file_sent");
              } catch {
                warnUnaudited(output);
              }
              return false;
            }),
          // A sink that stays broken also fails the success line that follows.
          (output) => {
            if (!sentFiles.length) return false;
            warnUnaudited(output);
            return true;
          },
        );
      },
    );
  }
  if (files)
    server.registerTool(
      "hab_file",
      {
        description: habFileTexts.file,
        inputSchema: publishedInputSchema(fileMcpSchemas.hab_file),
        ...security,
        // Changes no message state.
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async (input: unknown) => {
        let found: ReturnType<typeof fileContent> | undefined;
        let audited: AuditFile | undefined;
        const result = await executeDeliveryMcpOperation(
          resolveContext,
          gate,
          (verified) => {
            const prepared = prepareHabInvocation(
              service,
              verified,
              "hab_file",
              input,
              "agent",
            );
            const source = prepared.input as z.infer<typeof habFileSchema>;
            const file = agent.file!(prepared.context, source);
            found = fileContent(file, source);
            const { size, media_type, sha256 } = file;
            audited = { size, media_type, sha256 };
            return {};
          },
          // Runs once, before the content leaves: a failed audit line refuses the call.
          async () => {
            await gate?.file?.(audited!, "file_read");
            return false;
          },
        );
        return "isError" in result ? result : found!;
      },
    );
  return server;
}
/**
 * Unread mail and an unanswered doorbell, added to the recipient's own tool results so an
 * agent whose event task did not run learns it the next time it uses HAB (ADR-027). A
 * reminder that cannot be read never fails the tool.
 */
function inboxReminder(
  events: HabEvents | undefined,
  service: HabMcpService,
  context: unknown,
  reading: boolean,
) {
  if (!events || typeof service.peek !== "function") return null;
  try {
    // The caller's own unread view, filtered by the same authorization as hab_inbox and
    // left unread.
    const unread = service.peek(context, { limit: 50 }).map((message) => ({
      sender_id: message.sender_id,
      message_id: message.message_id,
      accepted_at: Date.parse(message.received_at),
    }));
    return events.reminder(context, unread, reading);
  } catch {
    return null;
  }
}
function createDeliveryServer(
  service: HabMcpService,
  resolveContext: DeliveryContextResolver,
  gate: DeliveryMcpGate | undefined,
  oauthScopes: readonly string[] | undefined,
  security: object,
  maxResponseBytes: number | undefined,
  absence: RecipientAbsence | undefined,
) {
  const server = createDeliveryMcpServer(
    service,
    resolveContext,
    gate,
    oauthScopes,
    {
      schemas: habMcpSchemas,
      prepare: (context, tool, input) =>
        prepareHabInvocation(service, context, tool, input),
    },
  );
  server.registerTool(
    "hab_resolve",
    {
      description:
        "Resolve one canonical HAB address to an immutable recipient ID. Optional as_address selects your registered local name, never grants identity. Save the result in the durable outbox; never re-resolve on retry. This grants no mailbox or execution rights.",
      inputSchema: publishedInputSchema(habMcpSchemas.hab_resolve),
      ...security,
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    (input: unknown) =>
      executeDeliveryMcpOperation(resolveContext, gate, (context) => {
        const prepared = prepareHabInvocation(
          service,
          context,
          "hab_resolve",
          input,
        );
        const { address } = parseHabResolveInput(prepared.input);
        return parseHabResolution(
          service.resolve(prepared.context, address),
          address,
        );
      }),
  );
  if (typeof service.peek === "function") {
    const peek = service.peek.bind(service);
    server.registerTool(
      "hab_peek",
      {
        description:
          "For the arrival notifier (ADR-021): return the caller's unread messages oldest first WITHOUT marking them read. Each has `display` (show it to the user as soon as it arrives), `choices` (what the user may pick; a reply to the user's own message offers 会話に渡す and あとで) and `handoff_prompt` (give it to the user's own session only after they chose 対応する or 会話に渡す). Reading and replying stay with the agent's hab_inbox and hab_reply.",
        inputSchema: publishedInputSchema(habMcpSchemas.hab_peek),
        ...security,
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      (input: unknown) => {
        const wait = inboxWait(service, gate, input, "hab_peek", "delivery");
        return executeDeliveryMcpOperation(
          resolveContext,
          gate,
          (context) => {
            const prepared = prepareHabInvocation(
              service,
              context,
              "hab_peek",
              input,
            );
            const {
              limit = 10,
              after,
              wait_secs,
            } = prepared.input as {
              limit?: number;
              after?: string;
              wait_secs?: number;
            };
            if (!Number.isInteger(limit) || limit < 1 || limit > 50)
              throw new MessagingError("invalid_request", {
                details: { field: "limit", min: 1, max: 50 },
              });
            if (
              wait_secs !== undefined &&
              (!Number.isInteger(wait_secs) || wait_secs < 0 || wait_secs > 60)
            )
              throw new MessagingError("invalid_request", {
                details: { field: "wait_secs", min: 0, max: 60 },
              });
            const found = peek(prepared.context, {
              limit,
              ...(after !== undefined ? { after: parsePeekCursor(after) } : {}),
              // Like hab_inbox, the body appears three times (text, display, handoff_prompt).
              ...(maxResponseBytes !== undefined
                ? { max_bytes: Math.max(1, maxResponseBytes - 4096) }
                : {}),
            });
            const messages = found.map((message) => {
              const fields = {
                message_id: message.message_id,
                from: message.from,
                kind: message.kind,
                text: message.text,
                data_parts: message.data_parts,
                files: message.files?.length,
                reply_by: message.expires_at,
                in_reply_to: message.in_reply_to?.message_id ?? null,
              };
              const entry: Partial<ReturnType<typeof inboxEntry>> =
                inboxEntry(message);
              // `text` stays: an adapter drawing `presentation` (ADR-026) needs the body.
              delete entry.notice;
              // The delivery catalog lists no files; hab_inbox does (ADR-041).
              delete entry.files;
              delete entry.sender_id;
              return {
                ...entry,
                // The immutable sender ID: (sender_id, message_id) names one message.
                sender_id: message.sender_id,
                display: formatIncomingDisplay(fields),
                handoff_prompt: formatHandoffPrompt(fields),
                // What the user may choose: a reply to their own message has two choices.
                choices: incomingChoices(fields).map((item) => ({ ...item })),
              };
            });
            // The arrival notifier peeks only while its session exists (ADR-032).
            absence?.noteRecipientRead(prepared.context);
            const result = {
              messages,
              // Pass it as `after` for the next page; null once nothing follows.
              next_cursor: found.length ? peekCursor(found.at(-1)!) : null,
              explanation: messages.length
                ? "These messages are still unread. Show `display` to the user; nothing was marked read. Call again with after: next_cursor for more."
                : "No more unread messages.",
            };
            return wait ? wait.annotate(result) : result;
          },
          wait?.again,
        );
      },
    );
  }
  if (typeof service.markRead === "function") {
    const markRead = service.markRead.bind(service);
    server.registerTool(
      "hab_mark_read",
      {
        description:
          "For the arrival notifier (ADR-021): mark one message from hab_peek read after the user chose 対応する or 対応しない, named by sender_id and message_id (two senders may use the same message_id). Returns read: false when the message is gone (expired, or read more than 7 days ago). It returns no body.",
        inputSchema: publishedInputSchema(habMcpSchemas.hab_mark_read),
        ...security,
        annotations: { idempotentHint: true },
      },
      (input: unknown) =>
        executeDeliveryMcpOperation(resolveContext, gate, (context) => {
          const prepared = prepareHabInvocation(
            service,
            context,
            "hab_mark_read",
            input,
          );
          const key = prepared.input as {
            sender_id: string;
            message_id: string;
          };
          const read = markRead(prepared.context, key);
          return {
            sender_id: key.sender_id,
            message_id: key.message_id,
            read,
            explanation: read
              ? "The message is marked read."
              : "No such message: it expired or was read more than 7 days ago.",
          };
        }),
    );
  }
  return server;
}

/**
 * events/list, events/subscribe and events/unsubscribe (ADR-022) on the agent catalog. Each
 * runs on the request's verified connection, like a tool; a refusal names a fixed reason.
 */
function registerHabEvents(
  server: McpServer,
  events: HabEvents,
  resolveContext: DeliveryContextResolver,
  gate: DeliveryMcpGate | undefined,
) {
  server.server.registerCapabilities({ events: {} } as never);
  const run = async (action: (context: unknown) => unknown) => {
    let finish:
      ((success: boolean, reason?: string) => Promise<void>) | undefined;
    try {
      gate?.check();
      finish = await gate?.begin();
      let context: unknown;
      try {
        context = await resolveContext();
      } catch {
        context = undefined;
      }
      if (context === null || context === undefined || context === false)
        throw new MessagingError("forbidden");
      const result = await action(context);
      await finish?.(true);
      return result as Record<string, unknown>;
    } catch (error) {
      const reason =
        error instanceof HabEventError
          ? error.reason
          : error instanceof MessagingError
            ? error.code
            : "operation_failed";
      await finish?.(false, reason).catch(() => {});
      if (error instanceof HabEventError)
        throw new ProtocolError(error.code, reason, { reason });
      throw new ProtocolError(-32600, reason, { reason });
    }
  };
  server.server.setRequestHandler(
    "events/list",
    { params: habEventParamSchemas.list },
    () => run((context) => events.list(context)),
  );
  server.server.setRequestHandler(
    "events/subscribe",
    { params: z.unknown() },
    (params) => run((context) => events.subscribe(context, params)),
  );
  server.server.setRequestHandler(
    "events/unsubscribe",
    { params: z.unknown() },
    (params) => run((context) => events.unsubscribe(context, params)),
  );
}
