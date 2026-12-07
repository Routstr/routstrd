import { mkdir } from "fs/promises";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import {
  CONFIG_DIR,
  CONFIG_FILE,
  DEFAULT_CONFIG,
  migrateLegacyConfig,
  validateEnclavaConfig,
  type RoutstrdConfig,
} from "../utils/config";
import { logger } from "../utils/logger";
import { parseMaxRequestBytes } from "./http/request-body-limit";

/**
 * The config file exists but cannot be read or parsed. Thrown by both loaders
 * instead of falling back to defaults: a daemon that "recovers" with defaults
 * would write them back over the operator's file (F1). Carries the path and
 * the underlying cause so startup can print an actionable message.
 */
export class ConfigUnreadableError extends Error {
  readonly path: string;
  readonly cause: unknown;

  constructor(path: string, cause: unknown) {
    super(
      `Daemon config at ${path} exists but could not be read: ${cause instanceof Error ? cause.message : String(cause)}. ` +
        "Fix or remove the file; the daemon will not fall back to defaults over it.",
    );
    this.name = "ConfigUnreadableError";
    this.path = path;
    this.cause = cause;
  }
}

const isErrno = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;

/**
 * Cached read failure, if the last read failed. Every load still reads the
 * file: a failed read re-throws this same instance, a successful read clears
 * it, and a successful save clears it since the written file parses by
 * construction.
 */
let unreadable: ConfigUnreadableError | undefined;

/** Snapshot the cached failure, if any, without touching disk. */
export function cachedConfigError(): ConfigUnreadableError | undefined {
  return unreadable;
}

function mergeConfig(content: string): RoutstrdConfig {
  const parsed = JSON.parse(content) as Record<string, unknown>;
  const migrated = migrateLegacyConfig(parsed);
  const merged = { ...DEFAULT_CONFIG, ...migrated, ...envConfigOverrides() };
  // Validation lives inside the load path so one cached failure covers both
  // an unparseable file and a schema the daemon refuses to run with. Only a
  // configured section is kept: a startup rewrite must not write an enclava
  // block nobody configured.
  if (migrated.enclava !== undefined) merged.enclava = validateEnclavaConfig(migrated.enclava);
  return merged;
}

const withDefaults = (): RoutstrdConfig => ({ ...DEFAULT_CONFIG, ...envConfigOverrides() });

export const REQUESTS_DIR = `${CONFIG_DIR}/requests`;

// The daemon config holds spend-capable credentials (the operator `nsec` and
// the NWC connection string), so the directory and file permissions must match
// the wallet seed handling (0700/0600), not the umask default (0755/0644).

function chmodIgnoreErrors(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Best effort on filesystems that do not support POSIX modes.
  }
}

/** Create the config directories (0700), correcting existing installs too. */
export function ensureDirsSync(): void {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  } catch {
    // Directory may already exist
  }
  chmodSync(CONFIG_DIR, 0o700);

  try {
    mkdirSync(REQUESTS_DIR, { recursive: true, mode: 0o700 });
  } catch {
    // Directory may already exist
  }
  chmodSync(REQUESTS_DIR, 0o700);
}

export async function ensureDirs(): Promise<void> {
  try {
    await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  } catch {
    // Directory may already exist
  }
  chmodSync(CONFIG_DIR, 0o700);

  try {
    await mkdir(REQUESTS_DIR, { recursive: true, mode: 0o700 });
  } catch {
    // Directory may already exist
  }
  chmodSync(REQUESTS_DIR, 0o700);
}

function repairConfigPermissions(): void {
  if (existsSync(CONFIG_FILE)) {
    chmodIgnoreErrors(CONFIG_FILE, 0o600);
  }
}

/**
 * Environment-variable overrides take precedence over config.json so operators
 * can set values via Cloudron/docker env (e.g. ROUTSTRD_MODELS_PUBKEY) without
 * hand-editing the config file.
 *
 * Exported for tests: it is the only place the environment is read, and it must
 * stay callable without touching disk — a test that happens to run after
 * `utils/config` has been imported would otherwise write the real config file.
 */
export function envConfigOverrides(): Partial<RoutstrdConfig> {
  const overrides: Partial<RoutstrdConfig> = {};
  if (process.env.ROUTSTRD_MODELS_PUBKEY) {
    overrides.routstrModelsPubkey = process.env.ROUTSTRD_MODELS_PUBKEY;
  }
  // A malformed byte cap must never disable the guard. The value is parsed with
  // the same strict parser the daemon uses for its own setting (decimal digits
  // only), so `ROUTSTRD_MAX_REQUEST_BYTES=20MB` cannot become a 20-byte cap that
  // rejects everything. A malformed override is dropped rather than defaulted
  // here: an override that cannot be read must leave the configured value
  // untouched (`config.json` may hold a deliberate cap), so this only warns.
  const rawMaxRequestBytes = process.env.ROUTSTRD_MAX_REQUEST_BYTES;
  if (rawMaxRequestBytes !== undefined && rawMaxRequestBytes !== "") {
    const parsed = parseMaxRequestBytes(rawMaxRequestBytes);
    if (parsed.ok) {
      overrides.maxRequestBytes = parsed.value;
    } else {
      logger.warn(
        `Ignoring ROUTSTRD_MAX_REQUEST_BYTES: ${parsed.reason}. ` +
          "Keeping the configured maxRequestBytes (or the default).",
      );
    }
  }
  return overrides;
}

/**
 * Read and validate the daemon config. ENOENT (first run, or the file removed
 * between the existence check and the read) yields defaults. Any other read
 * or parse failure, or a config the validator refuses, throws
 * `ConfigUnreadableError` — never a silent fallback to defaults.
 *
 * The read is always attempted: while a failure is cached, a failed read
 * re-throws that same instance (so a background job logs it once) and a
 * successful one clears it, so an operator who fixes the file recovers
 * without a restart. The config editors need this: they load before they
 * save, so a cache that short-circuited the read could never be cleared.
 */
export async function loadDaemonConfig(): Promise<RoutstrdConfig> {
  try {
    if (existsSync(CONFIG_FILE)) {
      repairConfigPermissions();
      const content = await Bun.file(CONFIG_FILE).text();
      const merged = mergeConfig(content);
      unreadable = undefined;
      return merged;
    }
  } catch (error) {
    if (isErrno(error, "ENOENT")) return withDefaults();
    throw rememberUnreadable(error);
  }
  return withDefaults();
}

export function loadDaemonConfigSync(): RoutstrdConfig {
  try {
    if (existsSync(CONFIG_FILE)) {
      repairConfigPermissions();
      const content = readFileSync(CONFIG_FILE, "utf-8");
      const merged = mergeConfig(content);
      unreadable = undefined;
      return merged;
    }
  } catch (error) {
    if (isErrno(error, "ENOENT")) return withDefaults();
    throw rememberUnreadable(error);
  }
  return withDefaults();
}

/** Cache a read failure and return the instance to throw: the existing one if present. */
function rememberUnreadable(error: unknown): ConfigUnreadableError {
  if (unreadable) return unreadable;
  unreadable = error instanceof ConfigUnreadableError ? error : new ConfigUnreadableError(CONFIG_FILE, error);
  return unreadable;
}

/**
 * Persist the daemon config atomically with owner-only permissions, mirroring
 * the wallet config writer (saveConfig in wallet/coco-client.ts): write a
 * 0600 temp file, then rename over the target. Synchronous so callers get
 * error propagation instead of silently dropping credential updates.
 */
export function saveDaemonConfig(config: RoutstrdConfig): void {
  ensureDirsSync();
  const temporaryFile = `${CONFIG_FILE}.${process.pid}.tmp`;
  try {
    writeFileSync(temporaryFile, JSON.stringify(config, null, 2), {
      mode: 0o600,
    });
    renameSync(temporaryFile, CONFIG_FILE);
  } catch (error) {
    try {
      unlinkSync(temporaryFile);
    } catch {
      // The temporary file may not have been created.
    }
    throw error;
  }
  // The file we just wrote parses by construction.
  unreadable = undefined;
  // renameSync preserves the temp file's mode, but chmod anyway so an
  // existing over-permissive file is corrected even on exotic filesystems.
  chmodIgnoreErrors(CONFIG_FILE, 0o600);
}
