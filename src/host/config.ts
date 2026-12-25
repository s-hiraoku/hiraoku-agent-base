/** Explicit private file composition. No configuration discovery or credential generation. */
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { registryOptionsSchema } from "../hab/sqlite-registry.ts";
import { readRuntimeConfig } from "../runtime-config.ts";
import { deliverySchema, filesSchema } from "./delivery.ts";
import { HOST_FILE_LIMITS } from "../messaging/contract.ts";
import { HAB_ADDRESS_PATTERN } from "../hab/registry.ts";
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const absolute = z.string().refine(isAbsolute);
const address = z.string().max(101).regex(new RegExp(HAB_ADDRESS_PATTERN));

const operatorIdentity = z.strictObject({
  address,
  agent_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$(?![\s\S])/),
  bearer_file: absolute,
});
const operatorMail = z
  .strictObject({
    mailbox: operatorIdentity.optional(),
    ping: operatorIdentity.optional(),
  })
  .refine(({ mailbox, ping }) => Boolean(mailbox || ping))
  .refine(
    ({ mailbox, ping }) =>
      !mailbox ||
      !ping ||
      (mailbox.agent_id !== ping.agent_id && mailbox.address !== ping.address),
  );
const operatorBearer = z.strictObject({
  version: z.literal(1),
  bearer: z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/i),
});
const keys = z.strictObject({
  version: z.literal(1),
  registry_fingerprint_key: z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/),
  delivery_fingerprint_key: z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/),
});
const hostSchema = z.strictObject({
  version: z.literal(1),
  directory: absolute,
  port: z.number().int().min(0).max(65535),
  ingress: z
    .strictObject({
      port: z.number().int().min(0).max(65535),
      resource_url: z.string(),
      oauth_file: absolute,
      allowed_origins: z.array(z.string()).max(8),
      /** MCP events for new mail on the agent endpoint (ADR-022). Absent means off. */
      events: z
        .strictObject({
          default_ttl_ms: z
            .number()
            .int()
            .min(60_000)
            .max(86_400_000)
            .optional(),
          max_ttl_ms: z.number().int().min(60_000).max(86_400_000).optional(),
          max_per_agent: z.number().int().min(1).max(64).optional(),
          poll_ms: z.number().int().min(500).max(60_000).optional(),
          outage_after_ms: z
            .number()
            .int()
            .min(1000)
            .max(86_400_000)
            .optional(),
          unanswered_after_ms: z
            .number()
            .int()
            .min(60_000)
            .max(86_400_000)
            .optional(),
          rering: z.boolean().optional(),
          quiet: z.boolean().optional(),
          /** ADR-032: session_gone answers in a row before an address is absent. */
          absent_after: z.number().int().min(1).max(20).optional(),
          /** ADR-032: a session_gone answer sooner than this after the last counted one is not counted again. */
          absent_spacing_ms: z.number().int().min(0).max(3_600_000).optional(),
          /**
           * Operator-registered doorbells (ADR-029): ring this public HTTPS URL when mail
           * arrives for the address. The secret (`whsec_…` signs, anything else is sent as a
           * Bearer token) is read from an owner-only file, never written in this config.
           */
          doorbells: z
            .array(
              z.strictObject({
                address: z.string().max(101),
                url: z.string().max(2048),
                secret_file: absolute,
              }),
            )
            .max(32)
            .optional(),
        })
        .optional(),
    })
    .optional(),
  keys_file: absolute,
  credentials_file: absolute,
  operator_mail: operatorMail.optional(),
  audit_directory: absolute,
  audit_max_bytes: positive,
  limits: z.strictObject({
    envelope_bytes: positive,
    text_bytes: positive,
    data_bytes: positive,
    parts: positive,
    json_depth: positive,
    json_nodes: positive,
  }),
  registry: registryOptionsSchema,
  delivery: deliverySchema,
  /** ADR-041: absent means no file parts, and nothing changes. */
  files: filesSchema.optional(),
  http: z.strictObject({
    max_request_bytes: positive,
    max_response_bytes: positive,
    timeout_ms: positive,
    max_active_requests: positive,
    requests_per_window: positive,
    window_ms: positive,
    /** How long hab_inbox may wait for new mail (ADR-028); 0 turns waiting off. */
    max_wait_ms: z.number().int().min(0).max(60000).default(25000),
  }),
});
/**
 * With `files`, one HTTP body must hold the files of a full message as serialized, plus its
 * envelope. JSON writes a control character in six bytes, so text files can outgrow base64.
 */
/** Above the longest `file_read` or `file_sent` audit line, which is about 300 bytes. */
const MINIMUM_FILE_AUDIT_BYTES = 512;
const schema = hostSchema.superRefine((config, context) => {
  const { files, limits, http } = config;
  if (!files) return;
  if (config.audit_max_bytes < MINIMUM_FILE_AUDIT_BYTES)
    context.addIssue({
      code: "custom",
      path: ["audit_max_bytes"],
      message: "too small for files",
    });
  const { count, text_file_bytes, total_bytes } = HOST_FILE_LIMITS;
  const needed =
    Math.max(
      Math.min(count * text_file_bytes, total_bytes) * 6,
      Math.ceil(total_bytes / 3) * 4,
    ) + limits.envelope_bytes;
  for (const key of ["max_request_bytes", "max_response_bytes"] as const)
    if (http[key] < needed)
      context.addIssue({
        code: "custom",
        path: ["http", key],
        message: "too small for files",
      });
});
function read(path: string) {
  // Preserve the existing bounded/canonical/private file reader and additionally reject hardlinks.
  if (!isAbsolute(path) || lstatSync(path).nlink !== 1)
    throw Error("host_config_rejected");
  return readRuntimeConfig(path);
}
/**
 * Startup refusal with a fixed reason code and, for schema failures, the offending
 * config field paths. Never carries file contents, paths, secrets or values.
 */
export class HostStartError extends Error {
  readonly reason: string;
  readonly fields: readonly string[];
  constructor(reason: string, fields: readonly string[] = []) {
    super("host_start_rejected");
    this.name = "HostStartError";
    this.reason = reason;
    this.fields = Object.freeze([...fields]);
  }
}
export function stage<T>(reason: string, action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof HostStartError) throw error;
    if (error instanceof z.ZodError)
      throw new HostStartError(
        reason,
        [
          ...new Set(
            error.issues.flatMap((issue) =>
              // Name a retired or misspelled section (such as `store`) instead of only its parent.
              issue.code === "unrecognized_keys"
                ? issue.keys.map((key) => [...issue.path, key].join("."))
                : [issue.path.join(".") || "(root)"],
            ),
          ),
        ]
          .sort()
          .slice(0, 16),
      );
    throw new HostStartError(reason);
  }
}
export function readOperatorBearer(path: string): string {
  return stage("operator_bearer_rejected", () =>
    operatorBearer.parse(read(path)),
  ).bearer;
}
/** Validates the operator config and returns it with decoded keys; throws HostStartError. */
export function readHostConfig(configPath: string) {
  const config = stage("config_invalid", () =>
    schema.parse(stage("config_file_rejected", () => read(configPath))),
  );
  const secrets = stage("keys_invalid", () =>
    keys.parse(stage("keys_file_rejected", () => read(config.keys_file))),
  );
  return {
    config,
    registry_fingerprint_key: Buffer.from(
      secrets.registry_fingerprint_key,
      "hex",
    ),
    delivery_fingerprint_key: Buffer.from(
      secrets.delivery_fingerprint_key,
      "hex",
    ),
    readCredentials: () => read(config.credentials_file),
    readOAuth: () =>
      config.ingress ? read(config.ingress.oauth_file) : undefined,
  };
}
