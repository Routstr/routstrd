const HOME = process.env.HOME || process.env.USERPROFILE || "";

import type { EnclavaMode, EnclavaTrustSpec } from "@routstr/sdk/bun";
import { validateEnclavaTrustSpec } from "@routstr/sdk/bun";

export const CONFIG_DIR = process.env.ROUTSTRD_DIR || `${HOME}/.routstrd`;
export const SOCKET_PATH = process.env.ROUTSTRD_SOCKET || `${CONFIG_DIR}/routstrd.sock`;
export const PID_FILE = process.env.ROUTSTRD_PID || `${CONFIG_DIR}/routstrd.pid`;
export const DB_PATH = `${CONFIG_DIR}/routstr.db`;
export const CONFIG_FILE = `${CONFIG_DIR}/config.json`;
export const LOGS_DIR = `${CONFIG_DIR}/logs`;
export const REQUEST_RESPONSE_LOGS_DIR = `${CONFIG_DIR}/request-response-logs`;

/**
 * How the daemon settles clients' inference costs.
 *
 * Declared once, in config, because that is where it is persisted and where
 * the CLI writes it. `apikeys` keeps a pseudonymous balance with each Routstr
 * node and refunds unused credit; `xcashu` is reserved (the CLI refuses to
 * select it and the daemon does not branch on it yet).
 *
 * `lazyrefund` was a member here for a while, but nothing ever persisted it -
 * it is only a prose alias for `apikeys` in `routstrd mode` and SKILL.md, so
 * treating it as a state the daemon could be in was misleading.
 */
export type ClientMode = "apikeys" | "xcashu";

/** NWC auto-refill configuration */
export interface NwcAutoRefillConfig {
  /** Whether auto-refill is enabled */
  enabled: boolean;
  /** Refill when Cashu balance drops below this many sats */
  threshold: number;
  /** Refill this many sats at a time */
  amount: number;
  /** Minimum time between refills in milliseconds */
  cooldownMs: number;
}

/**
 * Scheduled background refresh job (Nostr events, routstr21 models, and client
 * integrations). Missing values mean "enabled" with the default interval, so
 * older config files keep working unchanged.
 */
export interface AutoRefreshConfig {
  /** Run the recurring refresh job. Defaults to true. */
  enabled?: boolean;
  /** Milliseconds between refreshes. Defaults to 21 minutes. */
  intervalMs?: number;
}

/** NWC configuration section */
export interface NwcConfig {
  /** NWC mode: "funding_source" = NWC funds the cocod Cashu wallet */
  mode: "funding_source" | "standalone";
  /** NWC connection string (nostr+walletconnect://...) */
  connectionString?: string;
  /** Auto-refill settings */
  autoRefill?: NwcAutoRefillConfig;
}

export interface SessionSourceConfig {
  /** Flat transcript directory, or Bunkhouse state root for bunkhouse-state. */
  path: string;
  kind: "pi" | "bunkhouse" | "bunkhouse-state";
  /** Optional source/group label, distinct from the recorded cwd. */
  label?: string;
}

export interface RoutstrdConfig {
  sessionSources?: SessionSourceConfig[];
  port: number;
  host: string;
  provider: string | null;
  mode?: ClientMode;
  /**
   * SDK automatic model-path selection for DeepSeek V4.1 Flash.
   * Enabled by default. Change it through `routstrd models auto-model-path`
   * (`POST /settings/auto-model-path`): the daemon applies it to the next
   * routed request. A hand-edited file needs a daemon restart.
   */
  autoModelPath?: boolean;
  /**
   * Schema version of config.json, written by the daemon on every save.
   * Absent in files last written before versioning existed, which is what the
   * one-time migrations in `migrateLegacyConfig` key on.
   */
  configVersion?: number;
  /** Raw upstream request/response logging. Disabled by default because logs can contain sensitive prompts, outputs, and auth/payment headers. */
  requestResponseLogging?: {
    /** Enable raw request/response file logging. */
    enabled?: boolean;
    /** Root log directory. SDK writes requests/*.json and responses/*.jsonl below this directory. Defaults to ~/.routstrd/request-response-logs. */
    dir?: string;
  };
  daemonUrl?: string;
  /** URL of the auth proxy (routstrd-auth) for management endpoints (npubs, clients, usage).
   * Defaults to daemonUrl or localhost:{port} if not set. */
  authUrl?: string;
  nsec?: string;
  /** Nostr hex pubkey for routstr review/audit events (kind 38425). */
  routstrPubkey?: string;
  /** Nostr hex pubkey for the routstr-21 model list only (kind 38423). Falls back to routstrPubkey. */
  routstrModelsPubkey?: string;
  /** Nostr relay URLs for provider/model discovery (kinds 38421/38423/38425).
   * When unset, each method uses its own built-in defaults. */
  relays?: string[];
  /** NWC integration configuration */
  nwc?: NwcConfig;
  /** Scheduled refresh job settings (see AutoRefreshConfig). */
  autoRefresh?: AutoRefreshConfig;
  /**
   * Default max_completion_tokens (chat/completions) and max_output_tokens
   * (responses) injected into proxied requests when the client does not
   * supply one. Caps the completion budget the SDK prices against
   * (completion × maxTokens) instead of the provider's worst-case
   * max_completion_cost. Set to 0 to disable injection and always forward the
   * client's value as-is.
   */
  maxTokens?: number;
  /**
   * Largest request body the ingress will buffer, in bytes. Defaults to
   * 20 MiB, matching routstr-core's `max_request_body_bytes`: a body over
   * that cap is rejected by the node with a 413 before it is charged, so
   * forwarding one only burns provider retries and reservations. Raise it
   * only when every node this daemon routes to accepts the larger body.
   */
  maxRequestBytes?: number;
  /** Automatic update checks, startup prompts and notices. Defaults to true. */
  updateCheck?: boolean;
  /**
   * Enclava (TEE) routing policy, absent by default (`off`, no trust). `mode`
   * selects which origins may serve inference, wallet and refund traffic.
   * `pins` identify the node and image release authority. The SDK combines
   * the signed node listing and image/platform release with its safety baseline;
   * there is no local policy file. `verifier` optionally overrides the
   * verifier bundled with the SDK.
   */
  enclava?: EnclavaDaemonConfig;
}

export const ENCLAVA_MODES = ["off", "auto", "required", "exclude"] as const satisfies readonly EnclavaMode[];

/**
 * Validated `enclava` config section. There is nothing to pin: the signed
 * listing names its own address, the SDK carries the release signer, and the
 * signed release names its own image. Only the routing policy and an optional
 * verifier override are configuration.
 */
export interface EnclavaDaemonConfig {
  mode: EnclavaMode;
  /** Optional override of the verifier bundled with the SDK. */
  verifier?: EnclavaTrustSpec["verifier"];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Retired pin fields are refused by name; silence would read as acceptance. */
const RETIRED_ENCLAVA_FIELDS: Record<string, string> = {
  enabled: "set enclava.mode instead (off by default)",
  teeRequired: "set enclava.mode instead (off by default)",
  pins:
    "Enclava no longer takes pins. The node's signed listing supplies its own " +
    "address, the SDK supplies the release signer, and the signed kind-8428 " +
    "release names its own image. Keep only enclava.mode (and optionally verifier).",
};

/**
 * Validate the `enclava` section. Pure: no file I/O, no hashing; trust shape
 * is delegated to the SDK. Throws a TypeError naming the offending field.
 *
 * `required` needs no pin list: every discovered origin is a candidate, and
 * each request must show a live proof that matches a team-signed release.
 * Which origins actually qualify is answered by appraisal, not by config.
 */
export function validateEnclavaConfig(raw: unknown): EnclavaDaemonConfig {
  if (raw === undefined || raw === null) return { mode: "off" };
  if (!isRecord(raw)) throw new TypeError("config.enclava must be an object");
  for (const [field, hint] of Object.entries(RETIRED_ENCLAVA_FIELDS)) {
    if (field in raw) throw new TypeError(`config.enclava.${field} is not supported; ${hint}`);
  }
  if (typeof raw.mode !== "string" || !ENCLAVA_MODES.includes(raw.mode as EnclavaMode)) {
    throw new TypeError(`config.enclava.mode must be one of ${ENCLAVA_MODES.join(", ")}`);
  }
  const mode = raw.mode as EnclavaMode;
  const { verifier } = raw as unknown as EnclavaDaemonConfig;
  if (verifier === undefined) return { mode };
  const validated = validateEnclavaTrustSpec({ verifier, pins: [] });
  return { mode, ...(validated.verifier && { verifier: validated.verifier }) };
}

/**
 * routstr-core's `max_request_body_bytes` default (20 MiB). Kept in sync with
 * `settings.max_request_body_bytes` in routstr-core so the ingress rejects
 * locally exactly what the nodes would reject upstream.
 */
export const DEFAULT_MAX_REQUEST_BYTES = 20 * 1024 * 1024;

/**
 * Version of the config.json schema this build writes.
 *
 * Bump it when a default changes in a way that has to reach existing installs:
 * the daemon's startup rewrite materialises every default into the file, so a
 * stored value cannot be told apart from a chosen one without this marker.
 */
export const CONFIG_VERSION = 1;

/**
 * Migrate a config file parsed from disk to the current schema, once.
 *
 * The startup rewrite saves the merged config, so an older default is on disk
 * as if the operator had picked it. A file without `configVersion` predates
 * versioning, and a `false` in it cannot be intent: automatic model-path
 * selection used to default to off, so the value carries no information a
 * choice would carry. Dropping it lets the new default apply. A file that
 * carries a version keeps whatever it says, including an explicit opt-out
 * written after the upgrade.
 *
 * Pure so both the daemon and the CLI can apply it before merging defaults.
 */
export function migrateLegacyConfig(
  parsed: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof parsed.configVersion === "number") return parsed;
  const migrated = { ...parsed };
  if (migrated.autoModelPath === false) delete migrated.autoModelPath;
  migrated.configVersion = CONFIG_VERSION;
  return migrated;
}

export const DEFAULT_CONFIG: RoutstrdConfig = {
  port: 8008,
  host: "127.0.0.1",
  provider: null,
  mode: "apikeys",
  autoModelPath: true,
  configVersion: CONFIG_VERSION,
  updateCheck: true,
  maxTokens: 64000,
  maxRequestBytes: DEFAULT_MAX_REQUEST_BYTES,
};
