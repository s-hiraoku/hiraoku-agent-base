/**
 * Operator backup, verification, and cloud migration helper CLI (ADR-040).
 *
 *   hab-backup create --config <service.local.json> --out <dir> [--include-secrets] [--allow-running]
 *   hab-backup verify --dir <backup-dir>
 *   hab-backup prepare-target --dir <backup-dir> --state-dir <abs> --config-dir <abs> --audit-dir <abs>
 *              [--resource-url <https://...>] [--allowed-origin <https://...>] [--port <n>]
 *              [--ingress-port <n>] [--keep-loopback-doorbells]
 */
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
  HostBackupError,
  createHostBackup,
  prepareMigrationTarget,
  verifyHostBackup,
} from "../src/host/backup.ts";
import { HostStartError } from "../src/host/config.ts";

const usage = `usage:
  hab-backup create --config <service.local.json> --out <dir> [--include-secrets] [--allow-running]
  hab-backup verify --dir <backup-dir>
  hab-backup prepare-target --dir <backup-dir> --state-dir <abs> --config-dir <abs> --audit-dir <abs> [--resource-url <https://...>] [--allowed-origin <https://...>] [--port <n>] [--ingress-port <n>] [--keep-loopback-doorbells]`;

const FLAGS = new Set([
  "--include-secrets",
  "--allow-running",
  "--keep-loopback-doorbells",
]);

function parseArgs(argv: string[]) {
  const command = argv[0];
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (FLAGS.has(arg)) {
      flags.add(arg);
      continue;
    }
    if (!arg.startsWith("--") || i + 1 >= argv.length) return null;
    const val = argv[++i]!;
    const list = values.get(arg) ?? [];
    list.push(val);
    values.set(arg, list);
  }
  return { command, values, flags };
}

function one(values: Map<string, string[]>, key: string): string | undefined {
  const list = values.get(key);
  if (!list || list.length === 0) return undefined;
  if (list.length > 1) throw new HostBackupError("duplicate_argument", key);
  return list[0];
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new HostBackupError("invalid_port");
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || n > 65535)
    throw new HostBackupError("invalid_port");
  return n;
}

export function main(
  argv: string[],
  out: (line: string) => void = console.log,
): number {
  const parsed = parseArgs(argv);
  if (!parsed || !parsed.command) {
    out(usage);
    return 2;
  }
  try {
    switch (parsed.command) {
      case "create": {
        const configPath = one(parsed.values, "--config");
        const outDir = one(parsed.values, "--out");
        if (!configPath || !outDir) {
          out(usage);
          return 2;
        }
        const result = createHostBackup({
          configPath,
          outDir,
          includeSecrets: parsed.flags.has("--include-secrets"),
          allowRunning: parsed.flags.has("--allow-running"),
        });
        out(JSON.stringify(result));
        return 0;
      }
      case "verify": {
        const dir = one(parsed.values, "--dir");
        if (!dir) {
          out(usage);
          return 2;
        }
        out(JSON.stringify(verifyHostBackup(dir)));
        return 0;
      }
      case "prepare-target": {
        const backupDir = one(parsed.values, "--dir");
        const stateDir = one(parsed.values, "--state-dir");
        const configDir = one(parsed.values, "--config-dir");
        const auditDir = one(parsed.values, "--audit-dir");
        if (!backupDir || !stateDir || !configDir || !auditDir) {
          out(usage);
          return 2;
        }
        const allowedOrigins = parsed.values.get("--allowed-origin");
        const result = prepareMigrationTarget({
          backupDir,
          stateDir,
          configDir,
          auditDir,
          port: parsePort(one(parsed.values, "--port")),
          ingressPort: parsePort(one(parsed.values, "--ingress-port")),
          resourceUrl: one(parsed.values, "--resource-url"),
          ...(allowedOrigins?.length ? { allowedOrigins } : {}),
          dropLoopbackDoorbells: !parsed.flags.has("--keep-loopback-doorbells"),
        });
        out(JSON.stringify(result));
        return 0;
      }
      default:
        out(usage);
        return 2;
    }
  } catch (error) {
    if (error instanceof HostBackupError) {
      out(
        JSON.stringify({
          error: error.code,
          ...(error.detail ? { detail: error.detail } : {}),
        }),
      );
      return 1;
    }
    if (error instanceof HostStartError) {
      out(
        JSON.stringify({
          error: error.reason,
          ...(error.fields.length ? { fields: error.fields } : {}),
        }),
      );
      return 1;
    }
    out(JSON.stringify({ error: "backup_failed" }));
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
)
  process.exitCode = main(process.argv.slice(2));
