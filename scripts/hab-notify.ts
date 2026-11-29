/**
 * The arrival notifier CLI (ADR-021, ADR-039). Shows new HAB mail in the agent's own screen
 * through a configured adapter and applies the user's choice. Prints no tokens. Only `events`
 * (the Hermes Desktop reader), `statusline` (the Claude Code status line) and `show` (one
 * notice for its recipient) print message text, and only to the recipient's own screen.
 *
 *   hab-notify --product <product.json> run|units    every session in sessions_dir (long-poll or doorbell)
 *   hab-notify --config <notify.json> run|units      the same, as a product of one session
 *   hab-notify --config <notify.json> check          check once
 *   hab-notify --config <notify.json> list           notices waiting for a choice
 *   hab-notify --config <notify.json> decide <message_id> accept|later|decline [sender_id]
 *   hab-notify --config <notify.json> show-again <message_id> [sender_id]
 *   hab-notify --config <notify.json> show <message_id> [sender_id]
 *   hab-notify --config <notify.json> events [--limit N] [--after CURSOR] [--presentation]
 *   hab-notify --config <notify.json> action         Hermes Desktop actions_command (JSON on stdin)
 *   hab-notify --config <notify.json> statusline     Claude Code status line (JSON on stdin)
 *   hab-notify --config <notify.json> binding|states|adapter-action
 *   hab-notify --config <notify.json> login          token.oauth: one browser sign-in
 *   hab-notify antigravity-relay --spool <dir> --log <file>
 *
 * Screen types: jsonl, hermes-desktop, codex, antigravity, antigravity-desktop, claude-code.
 */
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessagingError } from "../src/messaging/delivery-service.ts";
import { login } from "../src/agent-notify/oauth-token.ts";
import { runRelay } from "../src/agent-notify/antigravity-relay.ts";
import {
  boundScreen,
  configSchema,
  configuredProbe,
  createNotifier,
  errorCode,
  expand,
  oauthOptions,
  oauthSource,
  oauthToken,
  readToken,
  readWakeSecret,
  shellWord,
  tokenProblem,
  tokenSource,
  type NotifyConfig,
  type TokenSource,
} from "./lib/notify-config.ts";
import {
  STATE_KEYS_MAX,
  STATE_REQUEST_BYTES,
  STATE_RESPONSE_BYTES,
  runAdapterApiCommand,
  runEventsCommand,
  runHermesActionCommand,
  runStatuslineCommand,
} from "./lib/notify-ipc.ts";

// Kept for callers that imported these from the CLI before they moved.
export {
  STATE_KEYS_MAX,
  STATE_REQUEST_BYTES,
  STATE_RESPONSE_BYTES,
  boundScreen,
  configSchema,
  createNotifier,
  errorCode,
  expand,
  oauthOptions,
  oauthSource,
  readToken,
  readWakeSecret,
  shellWord,
  tokenProblem,
  tokenSource,
};
export type { NotifyConfig, TokenSource };

/** Commands that build the product's session units (scripts/lib/notify-product.ts). */
const isProductCommand = (
  command: string | undefined,
): command is "run" | "units" => command === "run" || command === "units";

const isAdapterApiCommand = (
  command: string | undefined,
): command is "binding" | "states" | "adapter-action" =>
  command === "binding" || command === "states" || command === "adapter-action";

const usage = `usage:
  hab-notify --product <product.json> run|units
  hab-notify --config <notify.json> run|units|check|list
  hab-notify --config <notify.json> decide <message_id> accept|later|decline [sender_id]
  hab-notify --config <notify.json> show-again <message_id> [sender_id]
  hab-notify --config <notify.json> events [--limit N] [--after CURSOR] [--presentation]
  hab-notify --config <notify.json> action   (one decision as JSON on stdin)
  hab-notify --config <notify.json> statusline
  hab-notify --config <notify.json> binding|states|adapter-action
  hab-notify --config <notify.json> login    (token.oauth: one browser sign-in)
  hab-notify antigravity-relay --spool <dir> --log <file>`;

/**
 * `login`: one browser sign-in that gives the notifier its own grant. Prints the URL to
 * open (no secret), then whether a refresh token came back; never a token.
 */
async function loginCommand(
  config: NotifyConfig,
  out: (line: string) => void,
): Promise<number> {
  if (!("oauth" in config.token)) {
    out(JSON.stringify({ error: "oauth_not_configured" }));
    return 2;
  }
  const oauth = config.token.oauth;
  if (!oauth.authorization_endpoint || !oauth.redirect_uri) {
    out(JSON.stringify({ error: "oauth_not_configured" }));
    return 2;
  }
  try {
    const result = await login(
      oauthToken(config, oauth),
      {
        authorization_endpoint: oauth.authorization_endpoint,
        redirect_uri: oauth.redirect_uri,
        client_id: oauth.client_id,
        resource: oauth.resource ?? config.hab_url,
        ...(oauth.audience ? { audience: oauth.audience } : {}),
        ...(oauth.scope ? { scope: oauth.scope } : {}),
      },
      (url) => out(JSON.stringify({ open: url })),
    );
    out(JSON.stringify({ logged_in: true, ...result }));
    return 0;
  } catch (error) {
    out(
      JSON.stringify({
        error: error instanceof MessagingError ? error.code : "login_failed",
      }),
    );
    return 1;
  }
}

/**
 * `antigravity-relay --spool <dir> --log <file>`: runs until SIGTERM or SIGINT. It reads no
 * config and holds no token; agentapi comes from the app's environment.
 */
export async function relayCommand(
  args: string[],
  out: (line: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  const options: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if ((name !== "--spool" && name !== "--log") || !value || name in options) {
      out(usage);
      return 2;
    }
    options[name] = value;
  }
  const spool = options["--spool"];
  const log = options["--log"];
  if (!spool || !log || !isAbsolute(spool) || !isAbsolute(log)) {
    out(usage);
    return 2;
  }
  let stop = signal;
  if (!stop) {
    const controller = new AbortController();
    for (const name of ["SIGTERM", "SIGINT"] as const)
      process.once(name, () => controller.abort());
    stop = controller.signal;
  }
  try {
    await runRelay({ spool, log }, stop);
    return 0;
  } catch (error) {
    out(
      JSON.stringify({
        error: error instanceof Error ? error.message : "failed",
      }),
    );
    return 1;
  }
}

export async function main(
  args: string[],
  out = console.log,
  input: () => string = () => readFileSync(0, "utf8"),
) {
  if (args[0] === "antigravity-relay") return relayCommand(args.slice(1), out);
  const productPath = args[0] === "--product" ? args[1] : undefined;
  if (productPath && isProductCommand(args[2]) && args.length === 3) {
    const product = await import("./lib/notify-product.ts");
    return product.productCommand(
      () => product.readProduct(productPath),
      args[2],
      out,
    );
  }
  if (args[0] !== "--config" || !args[1] || !args[2]) {
    out(usage);
    return 2;
  }
  const config = configSchema.parse(
    JSON.parse(readFileSync(expand(args[1]), "utf8")),
  );
  const [command, id, choice, sender] = args.slice(2);
  if (isProductCommand(command)) {
    const product = await import("./lib/notify-product.ts");
    return product.productCommand(
      () => product.productOfOne(config),
      command,
      out,
    );
  }
  if (command === "login") return loginCommand(config, out);
  if (command === "events")
    return runEventsCommand(config, args.slice(3), out, usage);
  if (command === "statusline")
    return runStatuslineCommand(
      config,
      input,
      expand(args[1]),
      fileURLToPath(import.meta.url),
      out,
      usage,
    );
  if (isAdapterApiCommand(command))
    return runAdapterApiCommand(config, command, input, out);
  if (command === "action") return runHermesActionCommand(config, input, out);

  let created: ReturnType<typeof createNotifier>;
  try {
    created = createNotifier(config);
  } catch (error) {
    out(JSON.stringify({ error: errorCode(error, config) }));
    return 1;
  }
  const { notifier, store } = created;
  try {
    switch (command) {
      case "check": {
        const presence = await configuredProbe(config)?.();
        if (presence !== undefined && presence !== "present") {
          out(JSON.stringify({ shown: [], session: presence }));
          return 0;
        }
        out(JSON.stringify({ shown: await notifier.check() }));
        return 0;
      }
      case "list":
        out(
          JSON.stringify(
            notifier.open().map((record) => ({
              message_id: record.message_id,
              sender_id: record.sender_id,
              from: record.from,
              state: record.state,
              expires_at: record.expires_at,
            })),
          ),
        );
        return 0;
      case "decide":
        if (!id || !["accept", "later", "decline"].includes(choice ?? ""))
          break;
        out(
          JSON.stringify(
            await notifier.decide(
              id,
              choice as "accept" | "later" | "decline",
              sender,
            ),
          ),
        );
        return 0;
      case "show": {
        if (!id) break;
        // The optional third argument is the sender_id.
        const record = notifier.get(id, choice);
        if (!record) {
          out(JSON.stringify({ error: "invalid_request" }));
          return 1;
        }
        out(record.message.display);
        return 0;
      }
      case "show-again":
        if (!id) break;
        // The optional third argument is the sender_id.
        out(JSON.stringify(await notifier.showAgain(id, choice)));
        return 0;
    }
    out(usage);
    return 2;
  } catch (error) {
    out(JSON.stringify({ error: errorCode(error, config) }));
    return 1;
  } finally {
    store.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exitCode = await main(process.argv.slice(2));
