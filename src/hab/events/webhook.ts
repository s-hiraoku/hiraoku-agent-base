/**
 * Webhook signing, SSRF-safe callback URL validation, and bounded HTTPS/loopback POST
 * transport for HAB MCP Events (ADR-022 / ADR-029 / ADR-032).
 */
import { createHmac } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { z } from "zod";
import { MessagingError } from "../../messaging/delivery-service.ts";

export const HAB_EVENT_NAME = "hab.message.received";
export const habEventDefinition = Object.freeze({
  name: HAB_EVENT_NAME,
  description:
    "A message is waiting in your HAB inbox. Call hab_inbox to read it; the event carries no message content.",
  delivery: ["webhook"],
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      to: { type: "string", description: "Your HAB address." },
      session: {
        type: "string",
        description:
          "The session this address stands for; the address itself until an operator names it.",
      },
      arrived_at: { type: "string", format: "date-time" },
    },
    required: ["to", "arrived_at"],
    additionalProperties: false,
  },
});

/** JSON-RPC error for a callback that fails verification (MCP Events). */
export const CALLBACK_ENDPOINT_ERROR = -32015;
export class HabEventError extends Error {
  readonly code: number;
  readonly reason: string;
  constructor(code: number, reason: string) {
    super(reason);
    this.code = code;
    this.reason = reason;
  }
}
export const invalid = (reason: string) => new HabEventError(-32602, reason);
export const callbackFailed = (reason: string) =>
  new HabEventError(CALLBACK_ENDPOINT_ERROR, reason);

export type WebhookPost = (
  url: string,
  body: string,
  headers: Record<string, string>,
) => Promise<{ status: number; body: string }>;

/** Whether a thrown value is the forbidden refusal of an unauthorized caller. */
export const isForbidden = (error: unknown) =>
  error instanceof MessagingError && error.code === "forbidden";

export const subscribeParams = z.looseObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.looseObject({
    mode: z.string(),
    url: z.unknown(),
    secret: z.unknown().optional(),
  }),
  ttlMs: z.number().int().positive().nullable().optional(),
  cursor: z.unknown().optional(),
});
export const habEventParamSchemas = Object.freeze({
  list: z.looseObject({ cursor: z.string().optional() }),
  subscribe: subscribeParams,
  unsubscribe: z.looseObject({
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()).optional(),
    delivery: z.looseObject({ mode: z.string(), url: z.unknown() }),
  }),
});

// ---- Standard Webhooks signatures & operator secrets ----

const BEARER = /^[A-Za-z0-9._~+/=-]{16,512}$/;
/**
 * Headers a Bearer doorbell's receiver requires besides the token, by URL host. A Claude
 * scheduled task's fire endpoint refuses a request without `anthropic-version`.
 */
const BEARER_HOST_HEADERS: ReadonlyMap<
  string,
  Record<string, string>
> = new Map([["api.anthropic.com", { "anthropic-version": "2023-06-01" }]]);

/** The raw key of a `whsec_` secret; 24–64 bytes as MCP Events requires. */
export function webhookKey(secret: unknown): Buffer {
  if (
    typeof secret !== "string" ||
    secret.length > 200 ||
    !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)
  )
    throw invalid("invalid_secret");
  const key = Buffer.from(secret.slice(6), "base64");
  if (key.length < 24 || key.length > 64) throw invalid("invalid_secret");
  return key;
}

/** `v1,<base64 HMAC-SHA256 of "id.timestamp.body">`. */
export function signWebhook(
  secret: string,
  id: string,
  timestamp: number,
  body: string,
): string {
  return (
    "v1," +
    createHmac("sha256", webhookKey(secret))
      .update(`${id}.${timestamp}.${body}`)
      .digest("base64")
  );
}

/** A doorbell secret: a Standard Webhooks `whsec_` key, or a Bearer token. */
export function doorbellSecret(secret: unknown): string {
  if (typeof secret === "string" && secret.startsWith("whsec_")) {
    webhookKey(secret);
    return secret;
  }
  if (typeof secret !== "string" || !BEARER.test(secret))
    throw invalid("invalid_secret");
  return secret;
}

export function buildWebhookHeaders(
  url: string,
  secret: string,
  messageId: string,
  subscriptionId: string,
  body: string,
  timestamp: number,
): Record<string, string> {
  // An operator-registered doorbell may use a Bearer token instead of a signing key.
  if (!secret.startsWith("whsec_"))
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${secret}`,
      "webhook-id": messageId,
      "webhook-timestamp": String(timestamp),
      ...BEARER_HOST_HEADERS.get(new URL(url).host),
    };
  return {
    "Content-Type": "application/json",
    "webhook-id": messageId,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signWebhook(secret, messageId, timestamp, body),
    "X-MCP-Subscription-Id": subscriptionId,
  };
}

export function sessionReason(body: string): unknown {
  try {
    const parsed = JSON.parse(body) as { reason?: unknown };
    return parsed?.reason;
  } catch {
    return undefined;
  }
}

// ---- Callback URLs: public HTTPS only (plus operator loopback) ----

// Separate lists: an IPv6 rule such as ::ffff:0:0/96 would otherwise match every IPv4.
const blocked = new BlockList();
const blocked6 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  blocked6.addSubnet(net, bits, "ipv6");

/** Whether an IP literal is a public unicast address (IPv4-mapped forms are judged as IPv4). */
export function isPublicAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPublicAddress(mapped[1]);
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) return !blocked6.check(address, "ipv6");
  return false;
}

export function callbackUrl(raw: unknown): URL {
  let url: URL;
  try {
    if (typeof raw !== "string" || raw.length > 2048) throw Error();
    url = new URL(raw);
  } catch {
    throw invalid("invalid_callback_url");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    !host ||
    (isIP(host) !== 0 && !isPublicAddress(host)) ||
    /(^|\.)(localhost|local|internal)$/i.test(host)
  )
    throw invalid("invalid_callback_url");
  return url;
}

/**
 * An operator-registered doorbell URL (ADR-029). Besides public HTTPS it may be plain HTTP
 * to the loopback address literal with a port (ADR-032: a notifier on the same machine,
 * such as Hermes's). Only the operator's config can name it; agent subscriptions still go
 * through `callbackUrl`.
 */
export function operatorCallbackUrl(raw: unknown): URL {
  try {
    return callbackUrl(raw);
  } catch (error) {
    let url: URL;
    try {
      if (typeof raw !== "string" || raw.length > 2048) throw Error();
      url = new URL(raw);
    } catch {
      throw error;
    }
    if (!isLoopbackUrl(url)) throw error;
    return url;
  }
}

function isLoopbackUrl(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "[::1]") &&
    url.port !== "" &&
    !url.username &&
    !url.password &&
    !url.hash
  );
}

/** POST to an operator loopback doorbell: no name lookup, no redirects, 64 KiB, 10 s. */
export function createLoopbackPost(timeoutMs = 10_000): WebhookPost {
  return (raw, body, headers) =>
    new Promise((resolve, reject) => {
      const url = new URL(raw);
      if (!isLoopbackUrl(url)) {
        reject(callbackFailed("callback_not_public"));
        return;
      }
      const req = httpRequest(
        {
          host: url.hostname.replace(/^\[|\]$/g, ""),
          port: Number(url.port),
          path: url.pathname + url.search,
          method: "POST",
          headers: {
            ...headers,
            "Content-Length": String(Buffer.byteLength(body)),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 65_536) req.destroy(Error("response_too_large"));
            else chunks.push(chunk);
          });
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          res.on("error", reject);
        },
      );
      const timer = setTimeout(() => {
        req.destroy();
        reject(callbackFailed("timeout"));
      }, timeoutMs);
      req.on("close", () => clearTimeout(timer));
      req.on("error", reject);
      req.end(body);
    });
}

/** Public HTTPS for every callback, plus loopback HTTP for operator doorbells (ADR-032). */
export function createWebhookPost(
  https: WebhookPost = createHttpsPost(),
  loopback: WebhookPost = createLoopbackPost(),
): WebhookPost {
  return (raw, body, headers) => {
    let url: URL | undefined;
    try {
      url = new URL(raw);
    } catch {
      url = undefined;
    }
    return url && isLoopbackUrl(url)
      ? loopback(raw, body, headers)
      : https(raw, body, headers);
  };
}

type Lookup = (
  host: string,
) => Promise<readonly { address: string; family: number }[]>;

/**
 * POST over HTTPS to a public address: the name is resolved once, every answer must be
 * public, and the connection goes to the checked address while TLS still verifies the name.
 * No redirects, 64 KiB response cap. `timeoutMs` (10 s) is a wall-clock deadline for the
 * whole call, name resolution and the complete response included, so a callback that
 * trickles bytes cannot hold the sequential dispatcher.
 */
export function createHttpsPost(
  lookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true }),
  timeoutMs = 10_000,
): WebhookPost {
  return (raw, body, headers) => {
    let cancel: (() => void) | undefined;
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        cancel?.();
        reject(callbackFailed("timeout"));
      }, timeoutMs);
    });
    // A request created after the deadline (slow name resolution) is destroyed at once.
    const attempt = post(raw, body, headers, (destroy) => {
      cancel = destroy;
      if (expired) destroy();
    });
    attempt.catch(() => {});
    return Promise.race([attempt, deadline]).finally(() => clearTimeout(timer));
  };
  async function post(
    raw: string,
    body: string,
    headers: Record<string, string>,
    onRequest: (destroy: () => void) => void,
  ): Promise<{ status: number; body: string }> {
    const url = callbackUrl(raw);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses =
      isIP(host) !== 0
        ? [{ address: host, family: isIP(host) }]
        : await lookup(host);
    if (
      !addresses.length ||
      !addresses.every((a) => isPublicAddress(a.address))
    )
      throw callbackFailed("callback_not_public");
    const target = addresses[0];
    return await new Promise((resolve, reject) => {
      const req = request(
        url,
        {
          method: "POST",
          headers: {
            ...headers,
            "Content-Length": String(Buffer.byteLength(body)),
          },
          lookup: ((
            _hostname: string,
            options: { all?: boolean },
            callback: (...args: unknown[]) => void,
          ) =>
            options?.all
              ? callback(null, [target])
              : callback(null, target.address, target.family)) as never,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 65_536) req.destroy(Error("response_too_large"));
            else chunks.push(chunk);
          });
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          res.on("error", reject);
        },
      );
      onRequest(() => req.destroy(Error("timeout")));
      req.on("error", reject);
      req.end(body);
    });
  }
}
