/**
 * Safe host backup, verification, and cross-host migration target preparation (ADR-040).
 *
 * - `createHostBackup`: snapshots every SQLite DB in the host state directory via SQLite's
 *   `VACUUM INTO` (consistent even with `--allow-running`, omitting `owner.sqlite` and WAL/SHM)
 *   plus `volume.local.json`, and optionally copies private config/secret files (`--include-secrets`)
 *   into a fresh 0700 directory with 0600 files and a SHA-256 `manifest.json`.
 * - `verifyHostBackup`: validates permissions, file list, SHA-256 digests, and `PRAGMA integrity_check`
 *   on every SQLite database.
 * - `prepareMigrationTarget`: verifies a backup bundle (requiring secrets), restores state/config
 *   into a fresh canonical target layout (e.g. a Linux cloud VM), rewrites paths and
 *   `delivery.volume.expected_device` for the new volume, optionally updates `ingress.resource_url`
 *   and drops Mac-local loopback doorbells, and validates the resulting config with `readHostConfig`.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { readHostConfig, readOperatorBearer } from "./config.ts";
import {
  RUNTIME_CONFIG_MAX_BYTES,
  readRuntimeConfig,
} from "../runtime-config.ts";

function readPrivateJson(path: string, code: string): unknown {
  let fd: number | undefined;
  try {
    const size = assertPrivateRegularFile(path, code);
    if (size > RUNTIME_CONFIG_MAX_BYTES) throw new HostBackupError(code);
    const before = lstatSync(path);
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    const buf = Buffer.alloc(RUNTIME_CONFIG_MAX_BYTES + 1);
    const len = readSync(fd, buf, 0, buf.length, 0);
    const after = lstatSync(path);
    if (
      len > RUNTIME_CONFIG_MAX_BYTES ||
      [opened, after].some(
        (st) =>
          st.dev !== before.dev ||
          st.ino !== before.ino ||
          st.ctimeMs !== before.ctimeMs ||
          st.size !== before.size,
      )
    )
      throw new HostBackupError(code);
    return JSON.parse(buf.subarray(0, len).toString("utf8"));
  } catch (error) {
    if (error instanceof HostBackupError) throw error;
    throw new HostBackupError(code);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** SQLite stores that belong to host state and must be snapshotted (never `owner.sqlite`). */
const REQUIRED_DATABASES = ["registry.sqlite", "delivery.sqlite"] as const;
const OPTIONAL_DATABASES = [
  "events.sqlite",
  "oauth-pending.sqlite",
  "operator-mail.sqlite",
] as const;
const ALL_DATABASES = [...REQUIRED_DATABASES, ...OPTIONAL_DATABASES] as const;

export class HostBackupError extends Error {
  readonly code: string;
  readonly detail: string | undefined;
  constructor(code: string, detail?: string) {
    super(code);
    this.name = "HostBackupError";
    this.code = code;
    this.detail = detail;
  }
}

const relPath = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (p) =>
      !isAbsolute(p) &&
      !p.includes("\\") &&
      !p.split("/").some((seg) => seg === "" || seg === "." || seg === ".."),
  );

const manifestFileSchema = z.strictObject({
  path: relPath,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
});

const manifestSchema = z.strictObject({
  version: z.literal(1),
  created_at: z.string().refine((s) => Number.isFinite(Date.parse(s))),
  online: z.boolean(),
  includes_secrets: z.boolean(),
  databases: z.array(relPath).min(2).max(16),
  volume_file: relPath,
  config_files: z
    .strictObject({
      service: relPath,
      keys: relPath,
      credentials: relPath,
      oauth: relPath.optional(),
      operator_mail: z
        .strictObject({
          ping: relPath.optional(),
          mailbox: relPath.optional(),
        })
        .optional(),
      doorbells: z
        .array(
          z.strictObject({
            address: z.string().min(1).max(101),
            url: z.string().min(1).max(2048),
            file: relPath,
          }),
        )
        .max(32)
        .optional(),
      registry_doorbells: z
        .array(
          z.strictObject({
            agent_id: z.string().min(1).max(128),
            url: z.string().min(1).max(2048),
            file: relPath,
          }),
        )
        .max(64)
        .optional(),
    })
    .optional(),
  files: z.array(manifestFileSchema).min(1).max(128),
});

export type BackupManifest = z.infer<typeof manifestSchema>;

function sha256File(path: string): { sha256: string; bytes: number } {
  const bytes = readFileSync(path);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.byteLength,
  };
}

function assertPrivateRegularFile(path: string, code: string): number {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new HostBackupError(code);
  }
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    stat.nlink !== 1 ||
    (process.getuid !== undefined && stat.uid !== process.getuid())
  )
    throw new HostBackupError(code);
  return stat.size;
}

function assertPrivateDirectory(path: string, code: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new HostBackupError(code);
  }
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid !== undefined && stat.uid !== process.getuid())
  )
    throw new HostBackupError(code);
}

function isBusyError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "errcode" in error &&
    [5, 6].includes(Number(error.errcode) & 255)
  );
}

/**
 * Checks whether a host currently holds `owner.sqlite`'s exclusive lock without creating or
 * mutating the file.
 */
function assertHostStopped(stateDir: string): void {
  const ownerPath = join(stateDir, "owner.sqlite");
  if (!existsSync(ownerPath)) return;
  assertPrivateRegularFile(ownerPath, "host_owner_unsafe");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(ownerPath, { timeout: 0 });
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
  } catch (error) {
    throw new HostBackupError(
      isBusyError(error) ? "host_running" : "host_owner_unavailable",
    );
  } finally {
    db?.close();
  }
}

/**
 * Acquires a `BEGIN IMMEDIATE` writer barrier on every existing host SQLite database in
 * canonical order so no host or admin process can commit cross-database mutations (for
 * example, enrolling a new agent in `registry.sqlite` and accepting mail in `delivery.sqlite`)
 * while `VACUUM INTO` snapshots each database. Readers remain unblocked in both WAL and
 * rollback-journal modes, and every barrier is rolled back without mutating source DBs.
 */
function withCrossDatabaseSnapshotBarrier<T>(
  dbPaths: readonly string[],
  timeoutMs: number,
  action: () => T,
): T {
  const locks: DatabaseSync[] = [];
  try {
    for (const dbPath of dbPaths) {
      assertPrivateRegularFile(dbPath, "source_file_unsafe");
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(dbPath, { timeout: timeoutMs });
        db.exec("BEGIN IMMEDIATE");
        locks.push(db);
      } catch (error) {
        db?.close();
        throw new HostBackupError(
          isBusyError(error)
            ? "snapshot_barrier_busy"
            : "sqlite_snapshot_failed",
          basename(dbPath),
        );
      }
    }
    return action();
  } finally {
    for (let i = locks.length - 1; i >= 0; i--) {
      const db = locks[i]!;
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors during cleanup; closing releases the SQLite lock.
      }
      db.close();
    }
  }
}

/** Creates an atomic, self-contained SQLite copy via `VACUUM INTO` (no WAL/SHM residue). */
function snapshotSqlite(sourcePath: string, destinationPath: string): void {
  assertPrivateRegularFile(sourcePath, "source_file_unsafe");
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(sourcePath, { readOnly: true, timeout: 5000 });
    db.prepare("VACUUM INTO ?").run(destinationPath);
  } catch {
    throw new HostBackupError("sqlite_snapshot_failed", basename(sourcePath));
  } finally {
    db?.close();
  }
  chmodSync(destinationPath, 0o600);
}

function copyPrivateFile(sourcePath: string, destinationPath: string): void {
  assertPrivateRegularFile(sourcePath, "source_file_unsafe");
  copyFileSync(sourcePath, destinationPath);
  chmodSync(destinationPath, 0o600);
}

function writePrivateJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

function listRelativeFiles(root: string, current = root): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    if (entry.isSymbolicLink())
      throw new HostBackupError("backup_symlink_rejected");
    if (entry.isDirectory()) {
      assertPrivateDirectory(full, "backup_permissions_unsafe");
      results.push(...listRelativeFiles(root, full));
    } else if (entry.isFile()) {
      results.push(relative(root, full).split(sep).join("/"));
    } else {
      throw new HostBackupError("backup_unexpected_entry");
    }
  }
  return results.sort();
}

function isLoopbackUrlString(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      u.protocol === "http:" &&
      (u.hostname === "127.0.0.1" || u.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

function canonicalNewDirectory(target: string, code: string): string {
  if (!isAbsolute(target)) throw new HostBackupError(code);
  const parent = dirname(target);
  if (!existsSync(parent)) throw new HostBackupError(code);
  const canonicalParent = realpathSync(parent);
  const resolved = join(canonicalParent, basename(target));
  if (existsSync(resolved)) throw new HostBackupError("backup_target_exists");
  mkdirSync(resolved, { mode: 0o700 });
  chmodSync(resolved, 0o700);
  return realpathSync(resolved);
}

function ensureEmptyPrivateDirectory(target: string, code: string): string {
  if (!isAbsolute(target)) throw new HostBackupError(code);
  if (existsSync(target)) {
    const canonical = realpathSync(target);
    if (canonical !== target) throw new HostBackupError("target_path_symlink");
    assertPrivateDirectory(canonical, "target_permissions_unsafe");
    if (readdirSync(canonical).length > 0)
      throw new HostBackupError("target_not_empty");
    return canonical;
  }
  const parent = dirname(target);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
  const canonicalParent = realpathSync(parent);
  if (canonicalParent !== parent)
    throw new HostBackupError("target_path_symlink");
  mkdirSync(target, { mode: 0o700 });
  chmodSync(target, 0o700);
  return realpathSync(target);
}

export interface CreateHostBackupOptions {
  configPath: string;
  outDir: string;
  includeSecrets?: boolean;
  allowRunning?: boolean;
  /** Maximum milliseconds to wait for each DB's cross-database snapshot barrier (default 5000). */
  lockTimeoutMs?: number;
}

export interface CreateHostBackupResult {
  backup_dir: string;
  manifest_path: string;
  created_at: string;
  online: boolean;
  includes_secrets: boolean;
  databases: string[];
  file_count: number;
}

/** Creates a verified, private backup bundle of host state (and optionally secrets/config). */
export function createHostBackup(
  options: CreateHostBackupOptions,
): CreateHostBackupResult {
  const { config } = readHostConfig(options.configPath);
  const stateDir = config.directory;
  if (!options.allowRunning) assertHostStopped(stateDir);

  const dbTargets: Array<{ name: string; src: string; rel: string }> = [];
  for (const name of ALL_DATABASES) {
    const src = join(stateDir, name);
    if (!existsSync(src)) {
      if ((REQUIRED_DATABASES as readonly string[]).includes(name))
        throw new HostBackupError("required_database_missing", name);
      continue;
    }
    dbTargets.push({ name, src, rel: `state/${name}` });
  }

  const lockTimeoutMs = options.lockTimeoutMs ?? 5000;
  let outDir!: string;
  const databases: string[] = [];
  const volumeRel = "state/volume.local.json";

  withCrossDatabaseSnapshotBarrier(
    dbTargets.map((entry) => entry.src),
    lockTimeoutMs,
    () => {
      outDir = canonicalNewDirectory(options.outDir, "invalid_backup_out");
      const outState = join(outDir, "state");
      mkdirSync(outState, { mode: 0o700 });
      chmodSync(outState, 0o700);

      for (const entry of dbTargets) {
        snapshotSqlite(entry.src, join(outDir, entry.rel));
        databases.push(entry.rel);
      }

      copyPrivateFile(
        config.delivery.volume.identity_file,
        join(outDir, volumeRel),
      );
    },
  );

  const includeSecrets = options.includeSecrets === true;
  let configFiles: BackupManifest["config_files"];
  if (includeSecrets) {
    const outConfig = join(outDir, "config");
    mkdirSync(outConfig, { mode: 0o700 });
    chmodSync(outConfig, 0o700);

    const serviceRel = "config/service.local.json";
    const keysRel = "config/keys.local.json";
    const credentialsRel = "config/individuals.local.json";
    copyPrivateFile(options.configPath, join(outDir, serviceRel));
    copyPrivateFile(config.keys_file, join(outDir, keysRel));
    copyPrivateFile(config.credentials_file, join(outDir, credentialsRel));

    let oauthRel: string | undefined;
    if (config.ingress) {
      oauthRel = "config/oauth.local.json";
      copyPrivateFile(config.ingress.oauth_file, join(outDir, oauthRel));
    }

    let operatorMail: { ping?: string; mailbox?: string } | undefined;
    if (config.operator_mail) {
      operatorMail = {};
      if (config.operator_mail.ping) {
        operatorMail.ping = "config/operator-ping-bearer.local.json";
        copyPrivateFile(
          config.operator_mail.ping.bearer_file,
          join(outDir, operatorMail.ping),
        );
      }
      if (config.operator_mail.mailbox) {
        operatorMail.mailbox = "config/operator-mailbox-bearer.local.json";
        copyPrivateFile(
          config.operator_mail.mailbox.bearer_file,
          join(outDir, operatorMail.mailbox),
        );
      }
    }

    let doorbells: Array<{ address: string; url: string; file: string }> | undefined;
    if (config.ingress?.events?.doorbells?.length) {
      const outDoorbells = join(outConfig, "doorbells");
      mkdirSync(outDoorbells, { mode: 0o700 });
      chmodSync(outDoorbells, 0o700);
      doorbells = config.ingress.events.doorbells.map((entry, idx) => {
        const file = `config/doorbells/doorbell-${String(idx + 1).padStart(2, "0")}.secret`;
        copyPrivateFile(entry.secret_file, join(outDir, file));
        return { address: entry.address, url: entry.url, file };
      });
    }

    let registryDoorbells:
      | Array<{ agent_id: string; url: string; file: string }>
      | undefined;
    const snapEventsPath = join(outDir, "state/events.sqlite");
    const registryRows = readRegistryDoorbellRows(snapEventsPath);
    if (registryRows.length > 0) {
      const copied: Array<{ agent_id: string; url: string; file: string }> = [];
      let outRegDoorbells: string | undefined;
      for (const row of registryRows) {
        if (!existsSync(row.secret_file)) continue;
        if (!outRegDoorbells) {
          outRegDoorbells = join(outConfig, "registry-doorbells");
          mkdirSync(outRegDoorbells, { mode: 0o700 });
          chmodSync(outRegDoorbells, 0o700);
        }
        const file = `config/registry-doorbells/registry-doorbell-${String(copied.length + 1).padStart(2, "0")}.secret`;
        copyPrivateFile(row.secret_file, join(outDir, file));
        copied.push({ agent_id: row.agent_id, url: row.url, file });
      }
      if (copied.length > 0) registryDoorbells = copied;
    }

    configFiles = {
      service: serviceRel,
      keys: keysRel,
      credentials: credentialsRel,
      ...(oauthRel ? { oauth: oauthRel } : {}),
      ...(operatorMail ? { operator_mail: operatorMail } : {}),
      ...(doorbells ? { doorbells } : {}),
      ...(registryDoorbells ? { registry_doorbells: registryDoorbells } : {}),
    };
  }

  const tracked = listRelativeFiles(outDir);
  const files = tracked.map((path) => ({
    path,
    ...sha256File(join(outDir, path)),
  }));
  const created_at = new Date().toISOString();
  const manifest: BackupManifest = {
    version: 1,
    created_at,
    online: options.allowRunning === true,
    includes_secrets: includeSecrets,
    databases,
    volume_file: volumeRel,
    ...(configFiles ? { config_files: configFiles } : {}),
    files,
  };
  const manifestPath = join(outDir, "manifest.json");
  writePrivateJson(manifestPath, manifest);

  // Immediately self-verify the written bundle so callers never trust an unverified backup.
  verifyHostBackup(outDir);

  return {
    backup_dir: outDir,
    manifest_path: manifestPath,
    created_at,
    online: manifest.online,
    includes_secrets: includeSecrets,
    databases,
    file_count: files.length,
  };
}

export interface VerifyHostBackupResult {
  ok: true;
  backup_dir: string;
  created_at: string;
  online: boolean;
  includes_secrets: boolean;
  databases: string[];
  verified_files: number;
}

/** Verifies backup directory permissions, manifest digests, and SQLite integrity. */
export function verifyHostBackup(backupDir: string): VerifyHostBackupResult {
  if (!isAbsolute(backupDir) || !existsSync(backupDir))
    throw new HostBackupError("backup_not_found");
  const canonical = realpathSync(backupDir);
  if (canonical !== backupDir)
    throw new HostBackupError("backup_path_symlink");
  assertPrivateDirectory(canonical, "backup_permissions_unsafe");

  const manifestPath = join(canonical, "manifest.json");
  assertPrivateRegularFile(manifestPath, "manifest_unsafe");
  let manifest: BackupManifest;
  try {
    manifest = manifestSchema.parse(
      readPrivateJson(manifestPath, "manifest_unsafe"),
    );
  } catch (error) {
    if (error instanceof HostBackupError && error.code === "manifest_unsafe")
      throw error;
    throw new HostBackupError("manifest_invalid");
  }

  const actualFiles = listRelativeFiles(canonical).filter(
    (p) => p !== "manifest.json",
  );
  const expectedFiles = manifest.files.map((f) => f.path).sort();
  if (
    actualFiles.length !== expectedFiles.length ||
    actualFiles.some((p, i) => p !== expectedFiles[i])
  )
    throw new HostBackupError("backup_file_set_mismatch");

  for (const entry of manifest.files) {
    const full = join(canonical, entry.path);
    const size = assertPrivateRegularFile(full, "backup_permissions_unsafe");
    if (size !== entry.bytes)
      throw new HostBackupError("backup_checksum_mismatch", entry.path);
    const { sha256 } = sha256File(full);
    if (sha256 !== entry.sha256)
      throw new HostBackupError("backup_checksum_mismatch", entry.path);
  }

  for (const dbRel of manifest.databases) {
    if (!expectedFiles.includes(dbRel))
      throw new HostBackupError("backup_database_untracked", dbRel);
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(join(canonical, dbRel), {
        readOnly: true,
        timeout: 5000,
      });
      const rows = db.prepare("PRAGMA integrity_check").all() as Array<{
        integrity_check?: unknown;
      }>;
      if (rows.length !== 1 || rows[0]?.integrity_check !== "ok")
        throw new HostBackupError("sqlite_integrity_failed", dbRel);
    } catch (error) {
      if (error instanceof HostBackupError) throw error;
      throw new HostBackupError("sqlite_integrity_failed", dbRel);
    } finally {
      db?.close();
    }
  }

  return {
    ok: true,
    backup_dir: canonical,
    created_at: manifest.created_at,
    online: manifest.online,
    includes_secrets: manifest.includes_secrets,
    databases: [...manifest.databases],
    verified_files: manifest.files.length,
  };
}

export interface PrepareMigrationTargetOptions {
  backupDir: string;
  stateDir: string;
  configDir: string;
  auditDir: string;
  port?: number;
  ingressPort?: number;
  resourceUrl?: string;
  allowedOrigins?: string[];
  /** Default true: drops `http://127.0.0.1` / `http://[::1]` config doorbells for cloud targets. */
  dropLoopbackDoorbells?: boolean;
}

export interface PrepareMigrationTargetResult {
  config_path: string;
  state_dir: string;
  audit_dir: string;
  expected_device: number;
  databases: string[];
  resource_url: string | null;
  dropped_loopback_doorbells: string[];
  restored_registry_doorbells: string[];
  registry_doorbells_to_review: Array<{
    agent_id: string;
    host: string;
    loopback: boolean;
  }>;
}

function readRegistryDoorbellRows(
  eventsDbPath: string,
): Array<{ agent_id: string; url: string; secret_file: string }> {
  if (!existsSync(eventsDbPath)) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(eventsDbPath, { readOnly: true, timeout: 5000 });
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='hab_event_doorbells'",
      )
      .get();
    if (!hasTable) return [];
    return db
      .prepare(
        "SELECT agent_id, url, secret_file FROM hab_event_doorbells ORDER BY agent_id",
      )
      .all() as Array<{ agent_id: string; url: string; secret_file: string }>;
  } finally {
    db?.close();
  }
}

function inspectRegistryDoorbells(
  eventsDbPath: string,
  restoredIds: ReadonlySet<string>,
): Array<{ agent_id: string; host: string; loopback: boolean }> {
  return readRegistryDoorbellRows(eventsDbPath)
    .filter((row) => !restoredIds.has(row.agent_id))
    .map((row) => {
      let host = "invalid";
      try {
        host = new URL(row.url).host;
      } catch {
        // Keep safe placeholder.
      }
      return {
        agent_id: row.agent_id,
        host,
        loopback: isLoopbackUrlString(row.url),
      };
    });
}

/**
 * Restores a verified backup bundle into fresh target directories (e.g. a Linux cloud VM),
 * updates paths & `delivery.volume.expected_device`, and validates via `readHostConfig`.
 */
export function prepareMigrationTarget(
  options: PrepareMigrationTargetOptions,
): PrepareMigrationTargetResult {
  verifyHostBackup(options.backupDir);
  const canonicalBackup = realpathSync(options.backupDir);
  const manifest = manifestSchema.parse(
    readPrivateJson(join(canonicalBackup, "manifest.json"), "manifest_unsafe"),
  );
  if (!manifest.includes_secrets || !manifest.config_files)
    throw new HostBackupError("backup_missing_secrets");

  const stateDir = ensureEmptyPrivateDirectory(
    options.stateDir,
    "invalid_state_dir",
  );
  const configDir = ensureEmptyPrivateDirectory(
    options.configDir,
    "invalid_config_dir",
  );
  const auditDir = ensureEmptyPrivateDirectory(
    options.auditDir,
    "invalid_audit_dir",
  );

  // Restore SQLite databases and volume identity marker into target state directory.
  const restoredDatabases: string[] = [];
  for (const dbRel of manifest.databases) {
    const name = basename(dbRel);
    copyPrivateFile(join(canonicalBackup, dbRel), join(stateDir, name));
    restoredDatabases.push(name);
  }
  const targetVolumeFile = join(stateDir, "volume.local.json");
  copyPrivateFile(
    join(canonicalBackup, manifest.volume_file),
    targetVolumeFile,
  );
  const expectedDevice = lstatSync(stateDir).dev;

  // Restore keys and credentials into target config directory.
  const targetKeysFile = join(configDir, "keys.local.json");
  const targetCredentialsFile = join(configDir, "individuals.local.json");
  copyPrivateFile(
    join(canonicalBackup, manifest.config_files.keys),
    targetKeysFile,
  );
  copyPrivateFile(
    join(canonicalBackup, manifest.config_files.credentials),
    targetCredentialsFile,
  );

  const service = structuredClone(
    readRuntimeConfig(join(canonicalBackup, manifest.config_files.service)),
  ) as Record<string, unknown>;
  service.directory = stateDir;
  service.keys_file = targetKeysFile;
  service.credentials_file = targetCredentialsFile;
  service.audit_directory = auditDir;
  if (options.port !== undefined) service.port = options.port;

  const delivery = service.delivery as {
    volume: { identity_file: string; expected_device: number };
  };
  delivery.volume.identity_file = targetVolumeFile;
  delivery.volume.expected_device = expectedDevice;

  // Restore optional operator_mail bearers (must end with `.local.json` for readRuntimeConfig).
  if (
    manifest.config_files.operator_mail &&
    service.operator_mail &&
    typeof service.operator_mail === "object"
  ) {
    const om = service.operator_mail as {
      ping?: { bearer_file: string };
      mailbox?: { bearer_file: string };
    };
    if (manifest.config_files.operator_mail.ping && om.ping) {
      const dst = join(configDir, "operator-ping-bearer.local.json");
      copyPrivateFile(
        join(canonicalBackup, manifest.config_files.operator_mail.ping),
        dst,
      );
      readOperatorBearer(dst);
      om.ping.bearer_file = dst;
    }
    if (manifest.config_files.operator_mail.mailbox && om.mailbox) {
      const dst = join(configDir, "operator-mailbox-bearer.local.json");
      copyPrivateFile(
        join(canonicalBackup, manifest.config_files.operator_mail.mailbox),
        dst,
      );
      readOperatorBearer(dst);
      om.mailbox.bearer_file = dst;
    }
  }

  // Restore optional OAuth ingress and rewrite resource_url / doorbells.
  const droppedLoopbackDoorbells: string[] = [];
  let resourceUrl: string | null = null;
  if (
    manifest.config_files.oauth &&
    service.ingress &&
    typeof service.ingress === "object"
  ) {
    const ingress = service.ingress as {
      port: number;
      resource_url: string;
      oauth_file: string;
      allowed_origins: string[];
      events?: {
        doorbells?: Array<{
          address: string;
          url: string;
          secret_file: string;
        }>;
      };
    };
    const targetOAuthFile = join(configDir, "oauth.local.json");
    const oauthConfig = structuredClone(
      readRuntimeConfig(join(canonicalBackup, manifest.config_files.oauth)),
    ) as Record<string, unknown>;
    if (options.ingressPort !== undefined) ingress.port = options.ingressPort;
    if (options.resourceUrl !== undefined) {
      let parsed: URL;
      try {
        parsed = new URL(options.resourceUrl);
        if (parsed.protocol !== "https:") throw Error();
      } catch {
        throw new HostBackupError("invalid_resource_url");
      }
      ingress.resource_url = options.resourceUrl;
      oauthConfig.resource = options.resourceUrl;
      ingress.allowed_origins = options.allowedOrigins ?? [parsed.origin];
    } else if (options.allowedOrigins !== undefined) {
      ingress.allowed_origins = options.allowedOrigins;
    }
    writePrivateJson(targetOAuthFile, oauthConfig);
    ingress.oauth_file = targetOAuthFile;
    resourceUrl = ingress.resource_url;

    if (manifest.config_files.doorbells?.length && ingress.events) {
      const dropLoopback = options.dropLoopbackDoorbells !== false;
      const kept: Array<{ address: string; url: string; secret_file: string }> =
        [];
      let doorbellsDir: string | undefined;
      for (const entry of manifest.config_files.doorbells) {
        if (dropLoopback && isLoopbackUrlString(entry.url)) {
          droppedLoopbackDoorbells.push(entry.address);
          continue;
        }
        if (!doorbellsDir) {
          doorbellsDir = join(configDir, "doorbells");
          mkdirSync(doorbellsDir, { mode: 0o700 });
          chmodSync(doorbellsDir, 0o700);
        }
        const dst = join(doorbellsDir, basename(entry.file));
        copyPrivateFile(join(canonicalBackup, entry.file), dst);
        kept.push({
          address: entry.address,
          url: entry.url,
          secret_file: dst,
        });
      }
      if (kept.length > 0) ingress.events.doorbells = kept;
      else delete ingress.events.doorbells;
    }
  }

  const targetConfigPath = join(configDir, "service.local.json");
  writePrivateJson(targetConfigPath, service);

  // Validate the rewritten config through the exact same parser the host uses at startup.
  readHostConfig(targetConfigPath);

  // Restore bundled `events.sqlite` registry doorbell secrets (skipping loopback by default)
  // and update their `secret_file` paths in the target `events.sqlite`.
  const dropLoopback = options.dropLoopbackDoorbells !== false;
  const restoredRegistryDoorbells: string[] = [];
  const targetEventsPath = join(stateDir, "events.sqlite");
  if (
    manifest.config_files.registry_doorbells?.length &&
    existsSync(targetEventsPath)
  ) {
    let regDoorbellsDir: string | undefined;
    const updates: Array<{ agent_id: string; secret_file: string }> = [];
    for (const entry of manifest.config_files.registry_doorbells) {
      if (dropLoopback && isLoopbackUrlString(entry.url)) continue;
      if (!regDoorbellsDir) {
        regDoorbellsDir = join(configDir, "registry-doorbells");
        mkdirSync(regDoorbellsDir, { mode: 0o700 });
        chmodSync(regDoorbellsDir, 0o700);
      }
      const dst = join(regDoorbellsDir, basename(entry.file));
      copyPrivateFile(join(canonicalBackup, entry.file), dst);
      updates.push({ agent_id: entry.agent_id, secret_file: dst });
    }
    if (updates.length > 0) {
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(targetEventsPath, { timeout: 5000 });
        db.exec("BEGIN IMMEDIATE");
        const stmt = db.prepare(
          "UPDATE hab_event_doorbells SET secret_file = ? WHERE agent_id = ?",
        );
        for (const item of updates) {
          const info = stmt.run(item.secret_file, item.agent_id);
          if (Number(info.changes) > 0)
            restoredRegistryDoorbells.push(item.agent_id);
        }
        db.exec("COMMIT");
      } catch (error) {
        try {
          db?.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure.
        }
        throw error;
      } finally {
        db?.close();
      }
    }
  }

  const registryDoorbellsToReview = inspectRegistryDoorbells(
    targetEventsPath,
    new Set(restoredRegistryDoorbells),
  );

  return {
    config_path: targetConfigPath,
    state_dir: stateDir,
    audit_dir: auditDir,
    expected_device: expectedDevice,
    databases: restoredDatabases,
    resource_url: resourceUrl,
    dropped_loopback_doorbells: droppedLoopbackDoorbells,
    restored_registry_doorbells: restoredRegistryDoorbells,
    registry_doorbells_to_review: registryDoorbellsToReview,
  };
}
