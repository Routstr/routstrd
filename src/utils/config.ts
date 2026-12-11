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
   * Confidential upstream: requests sent with `x-routstr-verify: confidential`
   * run with the daemon as the TLS client of the node's provider, so the node
   * never sees the prompt or the response. Off unless `enabled`.
   */
  confidentialUpstream?: {
    enabled?: boolean;
    /** Upstream TLS hostnames trusted for the other end (exact, `*.x`, `**.x`). */
    trusted_hosts?: string[];
    /**
     * Node signing keys (hex or npub) whose offers are accepted. When unset,
     * the keys that announced the node's URL on Nostr (kind 38421) are used,
     * for https and onion nodes only.
     */
    node_pubkeys?: string[];
    /** Set false to require `node_pubkeys` (no pin from the Nostr announcement). */
    pin_from_announcement?: boolean;
    /** `cu-prover` binary (else CU_PROVER_BIN / CU_PROVER / PATH). */
    prover_path?: string;
    /**
     * Development only: allow plain-http nodes that are neither loopback nor
     * onion services. The node credential then travels unencrypted.
     */
    allow_insecure_transport?: boolean;
    /**
     * The framing of the connection to the provider (routstr-confidential
     * protocol v3): `"2"` is HTTP/2, a connection that is kept and serves many
     * requests after one two-party handshake; `"1.1"` is HTTP/1.1, a
     * connection per request. `auto` (default) takes the first one the node's
     * signed offer lists (the operator's preference) and falls back from
     * `"2"` to `"1.1"` on the same node when a connection fails to open
     * (`"2"` is then not tried on that node for 10 minutes). `"2"` or `"1.1"`
     * uses only that framing; a node that does not offer it is not used.
     * The local API is the same either way.
     */
    http?: "auto" | "2" | "1.1";
    /**
     * The largest connection deposit (msat) to accept from a node (default
     * 100000 = 100 sat). The node reserves it when a connection is set up and
     * releases it with the connection's first settled request; a connection
     * that ends without one loses it. A node that asks for more is not used.
     */
    maxConnectionDepositMsat?: number;
    /**
     * Pad each confidential request body to the next multiple of this many
     * bytes (an integer of at least 16), or to the next power of two with
     * `"pow2"`. Off by default. It hides the exact body size from observers
     * of the connections and from the provider; the node still learns the
     * prompt's token count.
     */
    padBucket?: number | "pow2";
    /**
     * Pre-warming: armed connections (the deposit held, the two-party
     * preprocessing and key share done, no provider connection yet), bound to
     * the credential only. Only keys with recent traffic keep one; an idle
     * daemon keeps none. Framing `"1.1"`: one per key. Framing `"2"`: one per
     * key while every open connection of the key is busy, so a burst does not
     * wait for a handshake.
     */
    prewarm?: {
      /** Default true. */
      enabled?: boolean;
      /** A key idle this long keeps no armed connection (default 10). */
      activityWindowMinutes?: number;
      /** Armed connections in total (default 4). */
      maxTotal?: number;
      /** Retire an armed connection this old (default 480; the node ends it at 600). */
      maxAgeSeconds?: number;
      /**
       * Arm only for nodes whose connection deposit (what an armed connection
       * that is never used costs) is at most this many msats (default 5000;
       * 0 never pre-warms a node that takes a deposit).
       */
      maxDepositMsat?: number;
    };
    /**
     * Framing-`"2"` connections: the pool that keeps and reuses them.
     */
    http2?: {
      /**
       * Which requests may share a connection, and so be linked to each
       * other by the provider (which sees them on one TLS connection):
       * `per-client` (default): the requests of one local client (its API
       * key, or without one its address) to one node; `shared`: all requests
       * to one node; `none`: a connection per request.
       */
      reuse?: "per-client" | "shared" | "none";
      /** Open connections per node, credential and client (default 4): overlapping requests served without waiting. */
      maxConnections?: number;
      /** Open connections in total (default 8). */
      maxTotal?: number;
      /**
       * Close a connection idle this long (default: 20 s before the node's
       * idle timeout, which its signed offer names). Never longer than that.
       */
      maxIdleSeconds?: number;
      /** Close a connection after this many requests (default: the node's limit, 100). */
      maxRequestsPerConnection?: number;
    };
  };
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

/** Validated `enclava` config section; `verifier`/`pins` mirror the SDK trust spec. */
export interface EnclavaDaemonConfig {
  mode: EnclavaMode;
  /** Optional override of the verifier bundled with the SDK. */
  verifier?: EnclavaTrustSpec["verifier"];
  pins?: EnclavaTrustSpec["pins"];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A config edit can remove pins while the daemon still has startup trust. */
export class MissingEnclavaPinsError extends TypeError {}

/**
 * Validate the `enclava` section. Pure: no file I/O, no hashing; trust shape
 * is delegated to the SDK. Throws a TypeError naming the offending field.
 *
 * Matrix (design §7.2): no key or `{ mode: "off" }` → `off`, no trust. `off`,
 * `auto` and `exclude` may exist with or without trust. `required` without
 * at least one pin is invalid at load time: fail closed here
 * rather than letting a daemon start in a mode it cannot honour. The legacy
 * `enabled` / `teeRequired` keys are rejected rather than ignored, since
 * nothing was released and a silently ignored setting reads as "on".
 */
export function validateEnclavaConfig(raw: unknown): EnclavaDaemonConfig {
  if (raw === undefined || raw === null) return { mode: "off" };
  if (!isRecord(raw)) throw new TypeError("config.enclava must be an object");
  for (const legacy of ["enabled", "teeRequired"]) {
    if (legacy in raw) {
      throw new TypeError(
        `config.enclava.${legacy} is not supported; set enclava.mode to one of ` +
          `${ENCLAVA_MODES.join(", ")} (off by default)`,
      );
    }
  }
  if (typeof raw.mode !== "string" || !ENCLAVA_MODES.includes(raw.mode as EnclavaMode)) {
    throw new TypeError(`config.enclava.mode must be one of ${ENCLAVA_MODES.join(", ")}`);
  }
  const mode = raw.mode as EnclavaMode;
  const { verifier, pins } = raw as unknown as EnclavaDaemonConfig;
  if (verifier !== undefined && !isRecord(verifier)) {
    throw new TypeError("config.enclava.verifier must be an object");
  }
  if (pins !== undefined && !Array.isArray(pins)) {
    throw new TypeError("config.enclava.pins must be an array");
  }
  // Never silently ignore a previously pinned local policy.
  if (Array.isArray(pins)) {
    pins.forEach((pin, index) => {
      if (!isRecord(pin)) throw new TypeError(`config.enclava.pins[${index}] must be an object`);
      for (const legacy of ["policyPath", "policySha256"]) {
        if (legacy in pin) {
          throw new TypeError(
            `config.enclava.pins[${index}].${legacy} is no longer supported. Remove policyPath and policySha256 ` +
              "from every pin; keep origin, coordinate, releasePubkey and imageRepository. " +
              "The SDK checks the node operator's 38421 listing and the Routstr team's 8428 image/platform release against SDK safety rules.",
          );
        }
      }
    });
  }
  const hasPins = Array.isArray(pins) && pins.length > 0;
  if (!hasPins) {
    if (verifier !== undefined) {
      throw new MissingEnclavaPinsError("config.enclava.pins must not be empty when a verifier is configured");
    }
    if (mode === "required") {
      throw new MissingEnclavaPinsError(
        "config.enclava: mode required needs at least one enclava.pins entry, or choose auto/exclude/off",
      );
    }
    return { mode };
  }
  // The SDK is the authority on pin and verifier shape.
  const validated = validateEnclavaTrustSpec({ ...(verifier ? { verifier } : {}), pins });
  return { mode, ...(validated.verifier && { verifier: validated.verifier }), pins: validated.pins };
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
