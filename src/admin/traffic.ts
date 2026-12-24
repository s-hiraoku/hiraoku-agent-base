import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hostAdminAddressesOf } from "../host/admin.ts";
import { readHostConfig } from "../host/config.ts";

const HOUR_MS = 60 * 60_000;
const BUCKETS = 24;

type Row = {
  recipient_id: string;
  accepted_at: number;
  acked_at: number | null;
};

/**
 * Accepted messages per UTC hour, oldest first, ending with the current hour, plus
 * the same messages per recipient and their time to ACK.
 * Counts rows of the delivery store, so every state counts once and a resend adds nothing.
 */
export function dashboardTraffic(configPath: string, now = Date.now()) {
  const { directory } = readHostConfig(configPath).config;
  const first = (Math.floor(now / HOUR_MS) - (BUCKETS - 1)) * HOUR_MS;
  const path = join(directory, "delivery.sqlite");
  let rows: Row[] = [];
  // No store yet means nothing was accepted. An unreadable one throws instead.
  if (existsSync(path)) {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    try {
      rows = db
        .prepare(
          "SELECT recipient_id, accepted_at, acked_at FROM delivery_messages WHERE accepted_at>=? AND accepted_at<?",
        )
        .all(first, first + BUCKETS * HOUR_MS) as unknown as Row[];
    } finally {
      db.close();
    }
  }
  const counts = new Array<number>(BUCKETS).fill(0);
  for (const row of rows)
    counts[Math.floor((row.accepted_at - first) / HOUR_MS)]! += 1;
  return {
    observed_at: new Date(now).toISOString(),
    buckets: counts.map((accepted, index) => ({
      start: new Date(first + index * HOUR_MS).toISOString(),
      accepted,
    })),
    recipients: byRecipient(configPath, directory, rows),
    ack: timeToAck(rows),
  };
}

/** Busiest first. `address: null` gathers every recipient without a known address. */
function byRecipient(configPath: string, directory: string, rows: Row[]) {
  // Without a registry no ID has an address; a registry that cannot be read throws.
  const addresses =
    rows.length && existsSync(join(directory, "registry.sqlite"))
      ? hostAdminAddressesOf(
          configPath,
          rows.map((row) => row.recipient_id),
        )
      : new Map<string, string>();
  const counts = new Map<string | null, number>();
  for (const row of rows) {
    const address = addresses.get(row.recipient_id) ?? null;
    counts.set(address, (counts.get(address) ?? 0) + 1);
  }
  return [...counts]
    .map(([address, accepted]) => ({ address, accepted }))
    .sort(
      (a, b) =>
        Number(a.address === null) - Number(b.address === null) ||
        b.accepted - a.accepted ||
        String(a.address).localeCompare(String(b.address)),
    );
}

/** ACK records receipt, not finished work. Messages without one are only counted. */
function timeToAck(rows: Row[]) {
  const times = rows
    .flatMap((row) =>
      row.acked_at === null ? [] : [row.acked_at - row.accepted_at],
    )
    .sort((a, b) => a - b);
  const middle = times.length / 2;
  return {
    median_ms: times.length
      ? Math.round(
          (times[Math.ceil(middle) - 1]! + times[Math.floor(middle)]!) / 2,
        )
      : null,
    max_ms: times.at(-1) ?? null,
    measured: times.length,
    unacked: rows.length - times.length,
  };
}
