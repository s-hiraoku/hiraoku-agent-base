/**
 * Resolves the active set of operator doorbells (ADR-029) from static host config and
 * live `hab:admin doorbell` registrations in `events.sqlite`.
 */
import { doorbellSecret, operatorCallbackUrl } from "../hab/events.ts";
import type {
  HabEvents,
  HabEventSource,
  StaticDoorbell,
} from "../hab/events.ts";
import { readDoorbellSecretFile } from "./doorbell-secret.ts";

export interface ConfiguredDoorbellInput {
  address: string;
  url: string;
  secret: string;
}

export interface PreparedConfigDoorbell {
  address: string;
  agent_id: string;
  url: string;
  secret: string;
}

/**
 * Validates every config doorbell at host startup (even entries superseded by a live
 * registry doorbell, so invalid config never starts and `doorbell remove` cannot fall
 * back to an unsafe URL or secret).
 */
export function prepareConfigDoorbells(
  doorbells: readonly ConfiguredDoorbellInput[],
  resolveAgentId: (address: string) => string | undefined,
): PreparedConfigDoorbell[] {
  const prepared = doorbells.map((doorbell) => {
    const agentId = resolveAgentId(doorbell.address);
    if (!agentId) throw Error("unknown_doorbell_address");
    return {
      address: doorbell.address,
      agent_id: agentId,
      url: doorbell.url,
      secret: doorbell.secret,
    };
  });
  try {
    for (const doorbell of prepared) {
      operatorCallbackUrl(doorbell.url);
      doorbellSecret(doorbell.secret);
    }
  } catch {
    throw Error("invalid_doorbell");
  }
  return prepared;
}

/**
 * Builds the per-pass doorbell resolver: `hab:admin doorbell` entries in `events.sqlite`
 * win over config entries for the same `agent_id`. Secret files are re-read every pass so
 * a temporarily unavailable file pauses delivery and recovers automatically once restored.
 */
export function buildDoorbellResolver(
  fromConfig: readonly PreparedConfigDoorbell[],
  eventSource: HabEventSource,
  getEvents: () => HabEvents,
): () => StaticDoorbell[] {
  return () => {
    const registered = getEvents().registeredDoorbells();
    const replaced = new Set(registered.map((row) => row.agent_id));
    return [
      ...fromConfig.filter((d) => !replaced.has(d.agent_id)),
      ...registered.flatMap(
        ({ agent_id, url: rawUrl, secret_file, added_at }) => {
          if (!eventSource.addressOf(agent_id)) return [];
          let url: string;
          try {
            url = operatorCallbackUrl(rawUrl).href;
          } catch {
            return [];
          }
          let secret: string | undefined;
          try {
            secret = doorbellSecret(readDoorbellSecretFile(secret_file));
          } catch {
            // The valid registration remains authoritative while its file is unavailable.
          }
          return [{ agent_id, url, secret, revision: added_at }];
        },
      ),
    ];
  };
}

/** Config doorbell addresses already superseded by a live registry entry at startup. */
export function replacedConfigDoorbellAddresses(
  fromConfig: readonly PreparedConfigDoorbell[],
  events: HabEvents,
): string[] {
  const registeredAtStart = new Set(
    events.registeredDoorbells().map((row) => row.agent_id),
  );
  return [
    ...new Set(
      fromConfig
        .filter((d) => registeredAtStart.has(d.agent_id))
        .map((d) => d.address),
    ),
  ];
}
