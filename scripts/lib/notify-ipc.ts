/**
 * Local IPC and adapter commands for `hab-notify`:
 * - `events` / `action` (Hermes Desktop local JSONL reader & button handler)
 * - `binding` / `states` / `adapter-action` (product-independent bounded state API)
 * - `statusline` (Claude Code local status line)
 *
 * Extracted from `scripts/hab-notify.ts` (Phase 4 / ADR-039) so the CLI entry stays small.
 */
import { z } from "zod";
import {
  SQLiteNotices,
  choicesOf,
  claudeCodeStatusLine,
  hermesDesktopPage,
  peekedMessageSchema,
} from "../../src/agent-notify/index.ts";
import { MessagingError } from "../../src/messaging/delivery-service.ts";
import {
  boundScreen,
  claudeBinding,
  createNotifier,
  errorCode,
  expand,
  hermesBinding,
  shellWord,
  type NotifyConfig,
} from "./notify-config.ts";

/** Requested state authority is scoped to these exact keys, never a whole-store snapshot. */
export const STATE_KEYS_MAX = 50;
export const STATE_REQUEST_BYTES = 64 * 1024;
export const STATE_RESPONSE_BYTES = 60 * 1024;

const stateKeySchema = z.strictObject({
  sender_id: z
    .string()
    .min(1)
    .refine((x) => Buffer.byteLength(x, "utf8") <= 512),
  message_id: z
    .string()
    .min(1)
    .refine((x) => Buffer.byteLength(x, "utf8") <= 512),
});
const stateKeysSchema = z
  .array(stateKeySchema)
  .max(STATE_KEYS_MAX)
  .refine(
    (keys) =>
      new Set(
        keys.map((key) => JSON.stringify([key.sender_id, key.message_id])),
      ).size === keys.length,
  );
type StateKeys = z.infer<typeof stateKeysSchema>;

function selectedStates(store: SQLiteNotices, keys?: StateKeys) {
  return keys === undefined
    ? store.all()
    : keys.flatMap((key) => {
        const record = store.get(key);
        return record ? [record] : [];
      });
}

function stateResponse(
  out: (value: string) => void,
  response: unknown,
): number {
  const text = JSON.stringify(response);
  if (Buffer.byteLength(text, "utf8") + 1 > STATE_RESPONSE_BYTES) {
    out(JSON.stringify({ error: "state_response_too_large" }));
    return 1;
  }
  out(text);
  return 0;
}

/** The card's binding, sent with every request from Hermes Desktop's actions_command. */
const cardBinding = {
  binding_id: z.string().min(1),
  backend_namespace: z.string().min(1),
  profile_scope: z.string().min(1),
  receiver_id: z.string().min(1),
  stored_session_id: z.string().min(1),
};

/**
 * What Hermes Desktop sends: `decide` for a button press on one card, `states` to ask what
 * each card of this conversation became (so a reopened conversation shows the choice made,
 * not the buttons again).
 */
const actionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("decide"),
    ...cardBinding,
    sender_id: z.string().min(1),
    message_id: z.string().min(1),
    choice: z.enum(["accept", "later", "decline"]),
  }),
  z.strictObject({
    action: z.literal("states"),
    ...cardBinding,
    keys: stateKeysSchema.optional(),
  }),
]);

/** Reads stdin through the injected reader, capped at 1 MiB. */
const readInput = (input: () => string) => input().slice(0, 1024 * 1024);

/**
 * `events [--limit N] [--after CURSOR] [--presentation]`: the Hermes Desktop reader page, as
 * one JSON line. `--presentation` (the HAB plugin's backend) adds `presentation` and `body`
 * to the events that have them (ADR-026); Desktop's own reader refuses unknown fields.
 */
export function runEventsCommand(
  config: NotifyConfig,
  args: string[],
  out: (line: string) => void,
  usage: string,
): number {
  const screen = config.screen;
  if (screen.type !== "hermes-desktop") {
    out(usage);
    return 2;
  }
  try {
    let limit = 100;
    let after: string | undefined;
    const presentation = args.includes("--presentation");
    const rest = args.filter((arg) => arg !== "--presentation");
    for (let i = 0; i < rest.length; i += 2) {
      const value = rest[i + 1];
      if (value === undefined) {
        out(usage);
        return 2;
      }
      if (rest[i] === "--limit") limit = Number(value);
      else if (rest[i] === "--after") after = value;
      else {
        out(usage);
        return 2;
      }
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      out(usage);
      return 2;
    }
    const page = hermesDesktopPage(
      expand(screen.path),
      hermesBinding(config, screen),
      {
        limit,
        ...(after !== undefined ? { after } : {}),
        presentation,
      },
    );
    out(JSON.stringify(page));
    return 0;
  } catch {
    out(JSON.stringify({ error: "failed" }));
    return 1;
  }
}

/** `statusline`: prints the waiting notice for Claude Code's bound session; never calls HAB. */
export async function runStatuslineCommand(
  config: NotifyConfig,
  input: () => string,
  configPath: string,
  cliPath: string,
  out: (line: string) => void,
  usage: string,
): Promise<number> {
  // A failed status line prints nothing: it must never break the Claude Code screen.
  try {
    const screen = config.screen;
    if (screen.type !== "claude-code") {
      out(usage);
      return 2;
    }
    let session: { session_id?: unknown } = {};
    try {
      session = JSON.parse(readInput(input)) as { session_id?: unknown };
    } catch {
      // No session JSON: show nothing.
    }
    const binding = claudeBinding(screen);
    const store = new SQLiteNotices(
      expand(config.store),
      boundScreen(config).target,
    );
    try {
      // The hints must run as shown: this node, the hab-notify CLI and this config.
      const command = [process.execPath, cliPath, "--config", configPath]
        .map(shellWord)
        .join(" ");
      const line = claudeCodeStatusLine(
        store.open(),
        binding,
        session,
        command,
      );
      if (line) out(line);
    } finally {
      store.close();
    }
  } catch {
    // Nothing to show.
  }
  return 0;
}

/**
 * Product-independent local API (`binding`, `states`, `adapter-action`): snapshots are
 * independent of notice pagination and fenced by connection, recipient and product session.
 */
export async function runAdapterApiCommand(
  config: NotifyConfig,
  command: "binding" | "states" | "adapter-action",
  input: () => string,
  out: (line: string) => void,
): Promise<number> {
  let store: SQLiteNotices | undefined;
  try {
    const screen = boundScreen(config);
    if (command === "binding") {
      out(
        JSON.stringify({
          binding_id: screen.target,
          capabilities: screen.capabilities ?? null,
          destination_binding: screen.binding,
        }),
      );
      return 0;
    }
    const request = z
      .strictObject({
        binding_id: z.string().min(1).max(128),
        ...(command === "adapter-action"
          ? {
              ...stateKeySchema.shape,
              choice: z.enum(["accept", "later", "decline"]),
            }
          : { keys: stateKeysSchema.optional() }),
      })
      .parse(
        JSON.parse(
          (() => {
            const text = input();
            if (Buffer.byteLength(text, "utf8") > STATE_REQUEST_BYTES)
              throw new MessagingError("invalid_request");
            return text;
          })(),
        ),
      );
    if (request.binding_id !== screen.target) {
      out(JSON.stringify({ error: "binding_mismatch" }));
      return 1;
    }
    if (command === "states") {
      store = new SQLiteNotices(expand(config.store), screen.target);
      const keys = (request as { keys?: StateKeys }).keys;
      return stateResponse(out, {
        binding_id: screen.target,
        states: selectedStates(store, keys).map(
          ({ sender_id, message_id, state, revision, message }) => ({
            sender_id,
            message_id,
            state,
            revision,
            choices: choicesOf(peekedMessageSchema.parse(message)),
          }),
        ),
        ...(keys === undefined ? {} : { scope: "requested", keys }),
      });
    }
    const created = createNotifier(config);
    store = created.store;
    const decision = request as {
      sender_id: string;
      message_id: string;
      choice: "accept" | "later" | "decline";
    };
    const result = await created.notifier.decide(
      decision.message_id,
      decision.choice,
      decision.sender_id,
    );
    const key = {
      sender_id: decision.sender_id,
      message_id: decision.message_id,
    };
    const record = store.get(key)!;
    // IDs were bounded before the decision and the binding is an exact fixed hash.
    // Never serialize the retained DB or message/choices after a side effect.
    out(
      JSON.stringify({
        ...result,
        binding_id: screen.target,
        revision: record.revision,
        scope: "requested",
        keys: [key],
        states: [{ ...key, state: record.state, revision: record.revision }],
      }),
    );
    return 0;
  } catch (error) {
    out(
      JSON.stringify({
        error:
          error instanceof z.ZodError
            ? "invalid_request"
            : errorCode(error, config),
      }),
    );
    return 1;
  } finally {
    store?.close();
  }
}

/** `action`: Hermes Desktop's actions_command (`decide` or `states` on stdin). */
export async function runHermesActionCommand(
  config: NotifyConfig,
  input: () => string,
  out: (line: string) => void,
): Promise<number> {
  // The press must be for a card this notifier showed: the same conversation, reader and
  // recipient. Anything else is refused before the store or HAB is touched.
  const screen = config.screen;
  const parsed = actionSchema.safeParse(
    (() => {
      try {
        const text = input();
        if (Buffer.byteLength(text, "utf8") > STATE_REQUEST_BYTES) return null;
        return JSON.parse(text);
      } catch {
        return null;
      }
    })(),
  );
  if (!parsed.success) {
    out(JSON.stringify({ error: "invalid_request" }));
    return 2;
  }
  if (
    parsed.data.binding_id !== boundScreen(config).target ||
    screen.type !== "hermes-desktop" ||
    parsed.data.stored_session_id !== screen.session_id ||
    parsed.data.backend_namespace !== screen.backend_namespace ||
    parsed.data.profile_scope !== screen.profile_scope ||
    parsed.data.receiver_id !== config.agent_id
  ) {
    out(JSON.stringify({ error: "binding_mismatch" }));
    return 1;
  }
  let created: ReturnType<typeof createNotifier>;
  try {
    created = createNotifier(config);
  } catch (error) {
    out(JSON.stringify({ error: errorCode(error, config) }));
    return 1;
  }
  const { notifier, store } = created;
  try {
    if (parsed.data.action === "states") {
      // Only the binding was checked; this reads the local record and never calls HAB.
      const keys = parsed.data.keys;
      return stateResponse(out, {
        states: selectedStates(store, keys).map((record) => ({
          sender_id: record.sender_id,
          message_id: record.message_id,
          state: record.state,
          revision: record.revision,
          choices: choicesOf(record.message),
        })),
        ...(keys === undefined ? {} : { scope: "requested", keys }),
      });
    }
    const result = await notifier.decide(
      parsed.data.message_id,
      parsed.data.choice,
      parsed.data.sender_id,
    );
    const record = store.get({
      message_id: parsed.data.message_id,
      sender_id: parsed.data.sender_id,
    });
    out(
      JSON.stringify({
        ...result,
        state: record!.state,
        revision: record!.revision,
      }),
    );
    return 0;
  } catch (error) {
    out(JSON.stringify({ error: errorCode(error, config) }));
    return 1;
  } finally {
    store.close();
  }
}
