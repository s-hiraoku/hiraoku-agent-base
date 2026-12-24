import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readHostConfig } from "../host/config.ts";

const HOUR_MS = 60 * 60_000;
const BUCKETS = 24;

/**
 * Accepted messages per UTC hour, oldest first, ending with the current hour.
 * Counts rows of the delivery store, so every state counts once and a resend adds nothing.
 */
export function dashboardTraffic(configPath: string, now = Date.now()) {
  const { directory } = readHostConfig(configPath).config;
  const first = (Math.floor(now / HOUR_MS) - (BUCKETS - 1)) * HOUR_MS;
  const counts = new Array<number>(BUCKETS).fill(0);
  const path = join(directory, "delivery.sqlite");
  // No store yet means nothing was accepted. An unreadable one throws instead.
  if (existsSync(path)) {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    try {
      for (const row of db
        .prepare(
          "SELECT CAST((accepted_at-?)/3600000 AS INTEGER) slot, count(*) n FROM delivery_messages WHERE accepted_at>=? AND accepted_at<? GROUP BY slot",
        )
        .all(first, first, first + BUCKETS * HOUR_MS) as unknown as {
        slot: number;
        n: number;
      }[])
        counts[row.slot] = row.n;
    } finally {
      db.close();
    }
  }
  return {
    observed_at: new Date(now).toISOString(),
    buckets: counts.map((accepted, index) => ({
      start: new Date(first + index * HOUR_MS).toISOString(),
      accepted,
    })),
  };
}
