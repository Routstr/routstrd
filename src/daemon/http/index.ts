import { readSessionIdentity } from "./session-identity";
import {
  switchTeeMode,
  TEE_MODES,
  type TeeMode,
} from "../enclava";
import { CORS_ROUTES, corsHeadersFor } from "./cors";
import { normalizeOfflineSweepMintUrl } from "../wallet/offline-sweep";
import { hasPendingTopUp } from "../wallet/topup-pending";
import { createHash, randomBytes } from "crypto";
import { type IncomingMessage, type ServerResponse } from "http";
import { Readable } from "stream";
import { StringDecoder } from "node:string_decoder";
import {
  routeRequests,
  beginRequestLifecycle,
  shouldTrackRequestLifecycle,
  isEnclavaNotEligibleError,
  isEnclavaPrewriteError,
  isInsufficientBalanceError,
  isProviderTopUpUnresolvedError,
  ProviderManager,
  formatModelPathWarmSummary,
  type RefundResult,
} from "@routstr/sdk/bun";
import type { RequestLifecycleDriver, UsageTrackingDriver, SdkLogger, ImageModelCuration } from "@routstr/sdk/bun";
import type { RoutstrdConfig } from "../../utils/config";
import type { RequestResponseLogSink } from "../request-response-log-sink";
import { getEncodedToken } from "@cashu/coco-core";
import type { HistoryEntry } from "@cashu/coco-core";
import { logger } from "../../utils/logger";
import { VERSION } from "../../version";
import { type ClientMode } from "../../utils/config";
import { isUpdateStateApplicable, readUpdateState, type UpdateState } from "../../utils/update-state";
import { ConfigUnreadableError, loadDaemonConfig, loadDaemonConfigSync, saveDaemonConfig } from "../config-store";
import {
  WalletHttpError,
  type WalletClient,
  type WalletRuntimeState,
  type WalletRecoveryProgress,
} from "../wallet/wallet-client";
import { receiveCashuToken } from "../wallet";
import { inspectParkedTokens, recoverParkedTokens } from "../wallet/parked-tokens";
import { getClientsFromStore } from "../../utils/clients";
import { getTimeWindowStart, getUsageSummary, parseTimeWindow } from "./usage-summary";
import { createUsageCalendar } from "./usage-calendar";
import { applyDefaultOutputTokenLimit } from "./request-body";
import {
  declaredBodyBytes,
  isRequestBodyTooLarge,
  RequestBodyTooLargeError,
  resolveMaxRequestBytes,
  sendRequestBodyTooLarge,
} from "./request-body-limit";
import { collapseDuplicatedV1, ensureV1Prefix } from "./request-path";
import {
  CONFIDENTIAL_OPT_IN_HEADER,
  isConfidentialPath,
  parseConfidentialOptIn,
  parseConfidentialReuseScope,
} from "./confidential-opt-in";
import {
  buildCooldownsOutput,
  type StoredCooldownEntry,
  type StoredFailureStreak,
} from "../../utils/cooldowns";
import {
  assessProviderReachability,
  orderProvidersForDisplay,
} from "../../utils/provider-reachability";

// Hop-by-hop headers describe the *upstream* connection, not this one, and must
// never be copied onto our response. In particular, copying the upstream's
// `Transfer-Encoding: chunked` while Node also frames the streamed body as
// chunked produces a duplicated `Transfer-Encoding: chunked, chunked` header,
// which strict HTTP/1.x clients (e.g. Go's net/http) reject with
// "too many transfer encodings". Node derives Content-Length for buffered
// bodies and Transfer-Encoding: chunked for streams itself.
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

type WalletStatusOutput = {
  daemon: "running";
  wallet: "connected" | "recovering" | "error";
  walletState: WalletRuntimeState;
  balances?: Record<string, number>;
  mode: ClientMode;
  /** Enclava routing policy. Additive: existing keys are unchanged. */
  tee: { mode: TeeMode };
  error?: string;
};

/**
 * One transition at a time. Chained on a module-level promise so two CLI
 * invocations serialize, and the chain always
 * stays resolved so one refusal cannot wedge later switches.
 */
let teeTransition: Promise<unknown> = Promise.resolve();

type DaemonDeps = {
  provider: string | null;
  server: { close(cb?: () => void): void };
  shutdown?: () => void;
  /** True once the daemon is stopping: new confidential requests are refused. */
  isStopping?: () => boolean;
  store: any;
  walletClient: WalletClient;
  walletAdapter: any;
  storageAdapter: any;
  discoveryAdapter: any;
  modelManager: any;
  ensureProvidersBootstrapped: () => Promise<void>;
  getRoutstr21Models: (forceRefresh?: boolean) => Promise<any[]>;
  /**
   * Every model the enabled providers serve, curated list or not, backing
   * `routstrd models --all`. Optional so existing callers and test doubles
   * keep working; absent, the route falls back to the curated view.
   */
  getAvailableModels?: (forceRefresh?: boolean) => Promise<any[]>;
  /**
   * Curated image-model recommendations (kind 38423, `d = routstr-image-models`).
   * Optional so existing callers and test doubles keep working; absent,
   * `GET /models` omits the field and clients fall back to price ordering.
   */
  getImageModelCuration?: (forceRefresh?: boolean) => Promise<ImageModelCuration>;
  getModelProviders: (
    modelId: string,
    includeDisabled?: boolean,
  ) => Promise<any>;
  /** Advertised model paths for one model, ranked like the router. */
  getModelPaths: (
    modelId: string,
    refresh?: boolean,
    includeDisabled?: boolean,
    autoModelPath?: boolean,
    candidatesOnly?: boolean,
  ) => Promise<any>;
  /** Which tier supplies a model's routing: local policy, local opt-out, advertiser, or none. */
  getModelPathPolicySource?: (
    modelId: string,
  ) => { source: "local" | "nostr" | "unpinned" | "none"; policy?: unknown };
  /**
   * Write the node's own model-path document. `{}` with no options clears it;
   * `merge` keeps entries not named, `remove` drops the named models.
   */
  setLocalModelPaths?: (
    models: Record<string, unknown>,
    options?: { merge?: boolean; remove?: readonly string[] },
  ) => Promise<unknown>;
  refreshProvidersAndModels: () => Promise<void>;
  mode?: ClientMode;
  /** Nostr hex pubkey for routstr review/audit events (kind 38425). */
  routstrPubkey?: string;
  /** Nostr hex pubkey for the routstr-21 model list only (kind 38423). Falls back to routstrPubkey. */
  routstrModelsPubkey?: string;
  providerManager: ProviderManager;
  refundClient: any;
  requestResponseLogSink?: RequestResponseLogSink;
  /** Re-prime the candidate origins' signed identities. Always present. */
  primeEnclavaProviders?: (force?: boolean) => Promise<void>;
  /** Whether the Enclava transport exists. Always true in a real daemon. */
  hasEnclavaTransport?: boolean;
  /** Discovery origins the daemon currently considers routable. */
  enclavaOrigins?: () => readonly string[];
  /** Persist a mode change; defaults to rewriting config.json. Injectable for tests. */
  persistTeeMode?: (mode: TeeMode) => void;
};

/**
 * Extracts the client ID from an incoming request by looking up the API key
 * in the store's clientIds list.
 */
function getClientIdFromRequest(
  req: IncomingMessage,
  store: { getState(): any },
): string | undefined {
  const authHeader = req.headers.authorization;
  const apiKey = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1] ?? req.headers["x-api-key"];
  if (typeof apiKey !== "string") return undefined;

  const clients = getClientsFromStore(store);
  const matchingClient = clients.find((c) => c.apiKey === apiKey);

  return matchingClient?.clientId;
}
function generateApiKey(): string {
  const bytes = randomBytes(24);
  return `sk-${bytes.toString("hex")}`;
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  // The declared length is checked before a byte is buffered, so an oversized
  // upload is refused without reading it. Chunked uploads declare no length,
  // so the same cap is enforced per chunk below.
  const declared = declaredBodyBytes(req);
  if (declared !== undefined && declared > maxBytes) {
    throw new RequestBodyTooLargeError(maxBytes);
  }

  return new Promise((resolve, reject) => {
    let data = "";
    const decoder = new StringDecoder("utf8");
    let received = 0;
    const cleanup = () => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
    };
    const onData = (chunk: Buffer | string) => {
      // Count wire bytes, not the decoded string length: a multi-byte character
      // spans several bytes, and the node's cap counts bytes.
      received += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
      if (received > maxBytes) {
        cleanup();
        // Stop reading rather than buffer the rest: the caller is refused, so
        // the remaining bytes are dead weight on this connection's memory.
        req.pause();
        reject(new RequestBodyTooLargeError(maxBytes));
        return;
      }
      // A UTF-8 character can span buffers. Preserve pending bytes until the next chunk.
      data += typeof chunk === "string" ? decoder.end() + chunk : decoder.write(chunk);
    };
    const onEnd = () => { cleanup(); resolve(data + decoder.end()); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onAborted = () => onError(new Error("Request aborted."));
    if (req.aborted) { onAborted(); return; }
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("error", onError);
    req.once("aborted", onAborted);
  });
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const bodyText = await readBody(req, maxBytes);
  if (!bodyText) {
    return {};
  }

  try {
    return JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    throw new WalletHttpError(400, "Invalid JSON body.");
  }
}

function parseSummaryTimeZone(url: URL): string | undefined {
  const requested = url.searchParams.get("timezone")?.trim();
  if (!requested) return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: requested }).resolvedOptions().timeZone;
  } catch {
    throw new WalletHttpError(400, "Invalid 'timezone': expected an IANA timezone.");
  }
}

function parseLimit(value: string | null, fallback = 10): number {
  const requested = Number.parseInt(value || String(fallback), 10);
  return Number.isFinite(requested) && requested > 0
    ? Math.min(requested, 100000) // Cap at 100k entries
    : fallback;
}

/** Normalize a provider URL for matching (add https:// and a trailing slash). */
function normalizeProviderBaseUrl(url: string): string {
  if (!url.startsWith("http")) {
    url = `https://${url}`;
  }
  return url.endsWith("/") ? url : `${url}/`;
}

/** The keys of the provider announcements (kind 38421) for `baseUrl` that
 *  carry a positive review, from the SDK's provider index (same evidence and
 *  trust gates as discovery). Anyone can announce any URL, so an announcement
 *  alone does not make its key a pin: only a key whose latest review label
 *  is one the daemon enables. */
export async function announcedNodePubkeys(
  deps: {
    modelManager: {
      getProviderReviewIndex(): Promise<{
        providerNodes: Map<string, Set<string>>;
        latestLabelByNode: Map<string, string>;
      }>;
      getEnabledReviewLabels(): string[];
    };
  },
  baseUrl: string,
): Promise<string[]> {
  const { providerNodes, latestLabelByNode } = await deps.modelManager.getProviderReviewIndex();
  const enabled = new Set(deps.modelManager.getEnabledReviewLabels());
  return [...(providerNodes.get(normalizeProviderBaseUrl(baseUrl)) ?? [])].filter((pubkey) => {
    const label = latestLabelByNode.get(pubkey);
    return label !== undefined && enabled.has(label);
  });
}

/** Read a tag value by name from a Nostr event's tag array. */
function tagValue(tags: string[][], name: string): string | null {
  for (const tag of tags) {
    if (tag[0] === name && typeof tag[1] === "string" && tag[1]) return tag[1];
  }
  return null;
}


function sendJson(
  res: ServerResponse,
  status: number,
  payload: Record<string, unknown>,
): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The reason behind a wrapped error. Enclava refusals keep the actual cause in
 * `cause`, which never reached the log: "identity is not ready" on its own
 * cannot tell a relay that did not answer from a node that withdrew.
 */
function describeCause(error: unknown): string {
  const reasons: string[] = [];
  let cause = (error as { cause?: unknown } | undefined)?.cause;
  for (let depth = 0; cause !== undefined && depth < 4; depth++) {
    const code = (cause as { code?: unknown })?.code;
    reasons.push(
      cause instanceof Error
        ? `${cause.name}${typeof code === "string" ? ` [${code}]` : ""}: ${cause.message}`
        : String(cause),
    );
    cause = (cause as { cause?: unknown })?.cause;
  }
  return reasons.map((reason) => `\n  because: ${reason}`).join("");
}

function getWalletStateMessage(state: WalletRuntimeState): string {
  switch (state) {
    case "LOCKED":
      return "Wallet is locked. Unlock it before performing wallet operations.";
    case "UNINITIALIZED":
      return "Wallet is not initialized. Run 'routstrd onboard' first.";
    case "RECOVERING":
      return "Wallet is recovering from a previous run. Balance and send/receive operations will be available once recovery completes.";
    case "ERROR":
      return "Wallet is in an error state.";
    default:
      return "Wallet is unavailable.";
  }
}

function respondWithError(
  res: ServerResponse,
  error: unknown,
  fallbackStatus = 500,
): void {
  if (error instanceof WalletHttpError) {
    sendJson(res, error.status, { error: error.message });
    return;
  }

  if (isRequestBodyTooLarge(error)) {
    sendRequestBodyTooLarge(res, error);
    return;
  }

  // Admin and /version handlers re-read config.json per request. An unreadable
  // file is a server-side fault, not a caller error: say so, with the path,
  // rather than a bare 500 that reads like a handler bug.
  if (error instanceof ConfigUnreadableError) {
    sendJson(res, 500, { error: error.message, error_type: "config_unreadable", path: error.path });
    return;
  }

  sendJson(res, fallbackStatus, { error: toErrorMessage(error) });
}

/** The 500 answer for a route that reported failures as a plain string. */
function respondRouteFailure(res: ServerResponse, error: unknown): void {
  if (isRequestBodyTooLarge(error)) {
    sendRequestBodyTooLarge(res, error);
    return;
  }

  res.writeHead(500, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: String(error) }));
}

async function respond(
  res: ServerResponse,
  getPayload: () => Promise<Record<string, unknown>>,
): Promise<void> {
  try {
    sendJson(res, 200, await getPayload());
  } catch (error) {
    respondWithError(res, error);
  }
}

function requireStringField(
  body: Record<string, unknown>,
  field: string,
): string | null {
  const value = body[field];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function getRequiredStringField(
  body: Record<string, unknown>,
  field: string,
): string {
  const value = requireStringField(body, field);
  if (!value) {
    throw new WalletHttpError(400, `Missing required '${field}' field.`);
  }
  return value;
}

function getRequiredPositiveNumberField(
  body: Record<string, unknown>,
  field: string,
): number {
  const value = body[field];
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  throw new WalletHttpError(400, `Missing required '${field}' field.`);
}

function optionalStringField(
  body: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = body[field];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalStringArrayField(
  body: Record<string, unknown>,
  field: string,
): string[] | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || !item.trim())
  ) {
    throw new WalletHttpError(400, `'${field}' must be an array of non-empty strings.`);
  }
  return value.map((item: string) => item.trim());
}

/**
 * The mode this process was started with.
 *
 * `mode` is startup-only: `routstrd mode` restarts the daemon to apply it, so
 * there is exactly one source of truth (the value handed to the handler at
 * construction). This helper used to consult `store.getState()?.mode` first,
 * a field nothing ever writes — so the branch was dead and its precedence over
 * `deps.mode` implied a second, phantom source of truth.
 */
function getCurrentMode(deps: DaemonDeps): ClientMode {
  return deps.mode ?? "apikeys";
}

/** One provider as `/providers` renders it, numbered from 1. */
type ProviderRow = {
  /** 1-based position in this list: the number the user types back. */
  index: number;
  baseUrl: string;
  disabled: boolean;
  manuallyDisabled: boolean;
  manuallyEnabled: boolean;
  reachable: boolean;
  lastModelFetchAt: number | null;
  modelCount: number;
  unreachableReason?: string;
  tee: boolean;
  teeEligible: boolean;
};

/**
 * Every discovered provider, in the order and with the numbering `providers
 * list` prints.
 *
 * `index` is the row's position in *this* list, so a numeric target in
 * `providers enable|disable|nostr-sync` resolves to the node the user just
 * read. Rows are numbered over the full discovered set — reachable first,
 * unreachable last (see `orderProvidersForDisplay`) — so hiding unreachable
 * nodes never renumbers the ones still listed, and `list` and `list --all`
 * agree on every number they both show.
 *
 * Every reader of a provider number must resolve it through this helper: a
 * second ordering somewhere else is exactly how a number starts pointing at
 * the wrong node.
 */
function buildProviderRows(deps: DaemonDeps): ProviderRow[] {
  const baseUrlsList: string[] = deps.store.getState().baseUrlsList || [];
  // Read disable/override state from the discovery adapter (the same source
  // the router/ProviderManager uses), not the mirror in the SdkStore, which
  // can lag behind the scheduled kind-38425 review sync — that updates the
  // adapter without touching the store.
  const manuallyEnabled = new Set<string>(
    (deps.discoveryAdapter.getManuallyEnabledProviders?.() || []) as string[],
  );
  const manuallyDisabled = new Set<string>(
    (deps.discoveryAdapter.getManuallyDisabledProviders?.() || []) as string[],
  );
  const disabledProviders = new Set<string>(
    [
      ...((deps.discoveryAdapter.getDisabledProviders() || []) as string[]),
      ...manuallyDisabled,
    ].filter((url) => !manuallyEnabled.has(url)),
  );
  // Adapter URLs are normalized (trailing slash); the store list may not be.
  const inSet = (set: Set<string>, baseUrl: string) =>
    set.has(baseUrl) || set.has(normalizeProviderBaseUrl(baseUrl));

  // ModelManager writes to the sharded discovery adapter, not the SdkStore
  // mirror. Read the same live cache the refresh pass updates; see
  // utils/provider-reachability.
  const reachability = assessProviderReachability(baseUrlsList, {
    lastModelsUpdate: Object.fromEntries(
      baseUrlsList.map((baseUrl) => [
        baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
        deps.discoveryAdapter.getProviderLastUpdate(baseUrl) ?? 0,
      ]),
    ),
    modelsFromAllProviders: deps.discoveryAdapter.getCachedModels(),
  });

  const mode = currentTeeMode(deps);
  // The SDK scans the stored listings to build this set. Snapshot it once per list.
  const claims: ReadonlySet<string> | undefined = deps.modelManager?.enclavaClaimedOrigins?.();
  const rows = baseUrlsList.map((baseUrl, discoveryIndex) => {
    const verdict = reachability[discoveryIndex];
    const origin = safeOrigin(baseUrl);
    const tee = origin !== undefined && claims?.has(origin) === true;
    return {
      baseUrl,
      tee,
      teeEligible: mode !== "required" || tee,
      disabled: inSet(disabledProviders, baseUrl),
      manuallyDisabled: inSet(manuallyDisabled, baseUrl),
      manuallyEnabled: inSet(manuallyEnabled, baseUrl),
      // One verdict per URL is guaranteed; defaulting to reachable keeps a
      // future helper change from hiding a working node.
      reachable: verdict?.reachable ?? true,
      lastModelFetchAt: verdict?.lastModelFetchAt ?? null,
      modelCount: verdict?.modelCount ?? 0,
      ...(verdict?.reason ? { unreachableReason: verdict.reason } : {}),
    };
  });

  return orderProvidersForDisplay(rows).map((row, position) => ({
    ...row,
    index: position + 1,
  }));
}

/**
 * Resolve a user-facing provider number (1-based, see `buildProviderRows`) to
 * its URL. Anything else — 0, a fraction, a string, a number past the end —
 * resolves to nothing so the caller can report it as skipped instead of
 * silently acting on a neighbour.
 */
function providerIndexToBaseUrl(
  rows: ProviderRow[],
  index: unknown,
): string | undefined {
  if (typeof index !== "number" || !Number.isInteger(index)) return undefined;
  return rows[index - 1]?.baseUrl;
}

/** The range a provider number may take, for error messages. */
function providerIndexRange(rows: ProviderRow[]): string {
  return rows.length === 0 ? "none — no providers discovered" : `1-${rows.length}`;
}

function currentTeeMode(deps: DaemonDeps): TeeMode {
  return deps.refundClient?.getEnclavaMode?.() ?? "off";
}

function safeOrigin(baseUrl: string): string | undefined {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return undefined;
  }
}

/** Adapter wiring for one mode transition; the transition itself is pure. */
function runTeeSwitch(deps: DaemonDeps, mode: TeeMode, force: boolean) {
  let persist = deps.persistTeeMode;
  if (!persist) {
    // The mode is the only trust-adjacent value left in the file, so a
    // transition needs no comparison against startup trust: there is no pin
    // list or origin set that a reload could contradict.
    try {
      const config = loadDaemonConfigSync();
      persist = (next) => saveDaemonConfig({ ...config, enclava: { ...config.enclava, mode: next } });
    } catch (error) {
      const cause = error instanceof ConfigUnreadableError ? error.cause : error;
      return {
        status: 500,
        payload: {
          error: cause instanceof Error ? cause.message : toErrorMessage(error),
          error_type: "tee_persist_failed",
          mode: deps.refundClient.getEnclavaMode(),
        },
      };
    }
  }
  return switchTeeMode({
    mode,
    force,
    hasTransport: !!deps.hasEnclavaTransport,
    discovered: ((deps.enclavaOrigins?.() ?? deps.discoveryAdapter.getBaseUrlsList?.() ?? []) as string[])
      .map(safeOrigin)
      .filter((origin: string | undefined): origin is string => !!origin),
    currentMode: () => deps.refundClient.getEnclavaMode() as TeeMode,
    setMode: (next) => deps.refundClient.setEnclavaMode(next),
    persist,
  });
}

async function buildStatusOutput(
  deps: DaemonDeps,
): Promise<WalletStatusOutput> {
  const mode = getCurrentMode(deps);
  const tee = { mode: currentTeeMode(deps) };

  try {
    const walletState = await deps.walletClient.getStatus();
    if (walletState === "RECOVERING") {
      return {
        daemon: "running",
        wallet: "recovering",
        walletState,
        mode,
        tee,
        error: getWalletStateMessage(walletState),
      };
    }
    if (walletState !== "UNLOCKED") {
      return {
        daemon: "running",
        wallet: "error",
        walletState,
        mode,
        tee,
        error: getWalletStateMessage(walletState),
      };
    }

    const balances = await deps.walletAdapter.getBalances();
    return {
      daemon: "running",
      wallet: "connected",
      walletState,
      balances,
      mode,
      tee,
    };
  } catch (error) {
    return {
      daemon: "running",
      wallet: "error",
      walletState: "ERROR",
      mode,
      tee,
      error: toErrorMessage(error),
    };
  }
}

async function buildWalletDetails(deps: DaemonDeps): Promise<{
  state: WalletRuntimeState;
  ready: boolean;
  balances?: Record<string, number>;
  unit?: "sat";
  activeMint?: string | null;
  defaultMint?: string | null;
  recovery?: WalletRecoveryProgress;
}> {
  const state = await deps.walletClient.getStatus();
  const recovery = await deps.walletClient.getRecoveryProgress?.();
  if (state !== "UNLOCKED") {
    return { state, ready: false, ...(recovery ? { recovery } : {}) };
  }

  const [balances, defaultMint] = await Promise.all([
    deps.walletAdapter.getBalances(),
    deps.walletClient.getDefaultMint(),
  ]);
  return {
    state,
    ready: true,
    balances,
    unit: "sat",
    activeMint: deps.walletAdapter.getActiveMintUrl(),
    defaultMint,
    ...(recovery ? { recovery } : {}),
  };
}

function makeSdkLogger(...parts: string[]): SdkLogger {
  const tag = parts.length ? parts.map((p) => `[${p}]`).join(" ") : undefined;
  const fmt = (...args: unknown[]) => (tag ? [tag, ...args] : args);
  return {
    log: (...args: unknown[]) => logger.log(...fmt(...args)),
    warn: (...args: unknown[]) => logger.warn(...fmt(...args)),
    error: (...args: unknown[]) => logger.error(...fmt(...args)),
    debug: (...args: unknown[]) => logger.debug(...fmt(...args)),
    child: (p: string) => makeSdkLogger(...parts, p),
  };
}

/**
 * Parse a `type` query parameter into a list of normalized transaction types.
 * Accepts comma-separated values and is case-insensitive.
 */
export function parseHistoryTypes(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);
}

/** Page size used when scanning history to apply a type filter. */
const HISTORY_TYPE_SCAN_PAGE_SIZE = 200;

/**
 * Return history entries matching `types`, with offset/limit applied after
 * filtering. The coco history repository only paginates by raw position, so we
 * scan pages until enough matches accumulate (or history is exhausted).
 */
export async function getHistoryByTypes(
  client: Pick<WalletClient, "getHistory">,
  types: string[],
  offset: number,
  limit: number,
): Promise<HistoryEntry[]> {
  const wanted = new Set(types);
  const matched: HistoryEntry[] = [];
  let scanOffset = 0;
  while (matched.length < offset + limit) {
    const page = await client.getHistory(scanOffset, HISTORY_TYPE_SCAN_PAGE_SIZE);
    for (const entry of page) {
      if (wanted.has(entry.type)) matched.push(entry);
    }
    if (page.length < HISTORY_TYPE_SCAN_PAGE_SIZE) break;
    scanOffset += HISTORY_TYPE_SCAN_PAGE_SIZE;
  }
  return matched.slice(offset, offset + limit);
}

export function createDaemonRequestHandler(deps: {
  provider: string | null;
  server: { close(cb?: () => void): void };
  shutdown?: () => void;
  /** True once the daemon is stopping: new confidential requests are refused. */
  isStopping?: () => boolean;
  store: any;
  walletClient: WalletClient;
  walletAdapter: any;
  storageAdapter: any;
  discoveryAdapter: any;
  modelManager: any;
  ensureProvidersBootstrapped: () => Promise<void>;
  getRoutstr21Models: (forceRefresh?: boolean) => Promise<any[]>;
  /**
   * Every model the enabled providers serve, curated list or not, backing
   * `routstrd models --all`. Optional so existing callers and test doubles
   * keep working; absent, the route falls back to the curated view.
   */
  getAvailableModels?: (forceRefresh?: boolean) => Promise<any[]>;
  getModelProviders: (
    modelId: string,
    includeDisabled?: boolean,
  ) => Promise<any>;
  /** Advertised model paths for one model, ranked like the router. */
  getModelPaths: (
    modelId: string,
    refresh?: boolean,
    includeDisabled?: boolean,
    autoModelPath?: boolean,
    candidatesOnly?: boolean,
  ) => Promise<any>;
  /** Which tier supplies a model's routing: local policy, local opt-out, advertiser, or none. */
  getModelPathPolicySource?: (
    modelId: string,
  ) => { source: "local" | "nostr" | "unpinned" | "none"; policy?: unknown };
  /**
   * Write the node's own model-path document. `{}` with no options clears it;
   * `merge` keeps entries not named, `remove` drops the named models.
   */
  setLocalModelPaths?: (
    models: Record<string, unknown>,
    options?: { merge?: boolean; remove?: readonly string[] },
  ) => Promise<unknown>;
  /** Curated image-model recommendations (kind 38423). Optional; see DaemonDeps. */
  getImageModelCuration?: (forceRefresh?: boolean) => Promise<ImageModelCuration>;
  refreshProvidersAndModels: () => Promise<void>;
  mode?: "xcashu" | "apikeys";
  /**
   * Default max_completion_tokens (chat/completions) / max_output_tokens
   * (responses) to inject when the client omits one.
   */
  maxTokens: number;
  /**
   * Largest request body the ingress will buffer, in bytes. Defaults to
   * 20 MiB to match routstr-core's `max_request_body_bytes`; see
   * request-body-limit.ts for why the ingress enforces it too.
   */
  maxRequestBytes?: number;
  /**
   * SDK automatic DeepSeek V4.1 Flash model-path selection, as of daemon
   * startup. The running value lives in the handler's `settings` holder, so
   * `POST /settings/auto-model-path` applies without a restart.
   */
  autoModelPath?: boolean;
  /**
   * Routing implementation. Injectable so tests can observe the arguments the
   * handler passes (e.g. the live `autoModelPath` value) without mocking the
   * SDK module.
   */
  routeRequests?: typeof routeRequests;
  /** Confidential-upstream settings (see RoutstrdConfig.confidentialUpstream). */
  confidentialUpstream?: RoutstrdConfig["confidentialUpstream"];
  /** Nostr hex pubkey for routstr review/audit events (kind 38425). */
  routstrPubkey?: string;
  /** Nostr hex pubkey for the routstr-21 model list only (kind 38423). Falls back to routstrPubkey. */
  routstrModelsPubkey?: string;
  usageTrackingDriver: UsageTrackingDriver;
  requestLifecycleDriver?: RequestLifecycleDriver;
  lifecycleOwnerInstanceId?: string;
  providerManager: ProviderManager;
  refundClient: any;
  requestResponseLogSink?: RequestResponseLogSink;
  /** Re-prime the candidate origins' signed identities. Always present. */
  primeEnclavaProviders?: (force?: boolean) => Promise<void>;
  /** Whether the Enclava transport exists. Always true in a real daemon. */
  hasEnclavaTransport?: boolean;
  /** Discovery origins the daemon currently considers routable. */
  enclavaOrigins?: () => readonly string[];
  /** Persist a mode change; defaults to rewriting config.json. Injectable for tests. */
  persistTeeMode?: (mode: TeeMode) => void;
  /** Reads the cached update state for GET /version; defaults to the on-disk cache. */
  loadUpdateState?: () => UpdateState | null;
  updateChecksEnabled?: () => boolean;
}) {
  // Settings the daemon can change while it runs live in a mutable holder shared
  // with the /settings routes. `autoModelPath` is read per routed request (see
  // routeRequests below), so persisting a new value applies it to the next
  // request — unlike `mode`, which stays startup-only in `deps`.
  const settings = { autoModelPath: deps.autoModelPath === true };
  // Resolved once: the cap is startup configuration, and re-parsing it per
  // request would only add work to the hot path.
  const maxRequestBytes = resolveMaxRequestBytes(deps.maxRequestBytes);

  const recoverRefundTokens = () =>
    recoverParkedTokens(deps.refundClient, deps.storageAdapter, {
      flush: deps.storageAdapter.flush?.bind(deps.storageAdapter),
      checkSpent: deps.walletClient?.checkParkedProofsSpent?.bind(deps.walletClient),
    });

  return async function handler(req: IncomingMessage, res: ServerResponse) {
    const host = req.headers.host || "localhost";
    const url = new URL(req.url || "/", `http://${host}`);

    // The node canonicalizes exactly ONE optional "v1/" segment (routstr-core
    // `_canonical_api_path`). A client whose base URL already ends in /v1 while
    // its transport appends /v1 itself — the Anthropic SDKs do, the OpenAI ones
    // do not — would otherwise get a paid upstream 404 from every provider in
    // the pool. Collapse the duplicate before any routing or payment decision.
    const canonicalPath = collapseDuplicatedV1(url.pathname);
    if (canonicalPath !== url.pathname) {
      logger.warn(
        `[daemon] Collapsing duplicated '/v1' in request path: ${url.pathname} -> ${canonicalPath}`,
      );
      url.pathname = canonicalPath;
    }

    // CORS is an allowlist of routes, not a global switch: `corsHeadersFor`
    // returns null for every other path, so wallet, settings, token and client
    // routes answer no preflight and carry no `access-control-allow-origin`.
    // Vary even for denied or absent origins, so caches cannot reuse that
    // variant for an allowed origin. Keep other routes' headers unchanged.
    if (CORS_ROUTES.has(url.pathname)) res.setHeader("vary", "origin");
    const cors = corsHeadersFor(req.method || "GET", url.pathname, req.headers.origin);
    if (cors) {
      for (const [key, value] of Object.entries(cors)) res.setHeader(key, value);
    }
    if (req.method === "OPTIONS") {
      if (cors) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Only POST is supported." }));
      return;
    }

    // Refuse an oversized upload before any route work: a declared length over
    // the cap needs no routing decision, lifecycle row, or payment to reject.
    // Every route is covered — wallet/admin bodies are as large as the caller
    // chooses. A chunked upload declares nothing and is caught per chunk in
    // readBody instead.
    //
    // This runs before the content-type check below: a refused upload is left
    // unread by design, so answering 413 (which closes the connection) is the
    // cheaper verdict for a known-oversized body than 415, which holds the
    // unread body on an open keep-alive connection.
    if (req.method === "POST") {
      const declared = declaredBodyBytes(req);
      if (declared !== undefined && declared > maxRequestBytes) {
        logger.warn(
          `[daemon] Rejecting ${req.url ?? "request"}: declared body of ${declared} bytes exceeds the ${maxRequestBytes} byte limit`,
        );
        sendRequestBodyTooLarge(res, new RequestBodyTooLargeError(maxRequestBytes));
        return;
      }
    }

    if (
      req.method === "POST" &&
      (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json"
    ) {
      sendJson(res, 415, { error: "Content-Type must be application/json." });
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && url.pathname === "/ping") {
      sendJson(res, 200, { output: "pong" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/status") {
      const output = await buildStatusOutput(deps);
      sendJson(res, 200, { output });
      return;
    }

    // Version of the running daemon plus the cached result of its last
    // background update check. Read-only and cheap: the daemon refreshes the
    // cache on its own schedule, so CLI/TUI clients just read it.
    if (req.method === "GET" && url.pathname === "/version") {
      const state = (deps.loadUpdateState ?? readUpdateState)();
      let enabled: boolean;
      try {
        enabled = (deps.updateChecksEnabled ??
          (() => loadDaemonConfigSync().updateCheck !== false))();
      } catch (error) {
        // Not inside respond(); without this an unreadable config.json would
        // escape the handler instead of answering.
        respondWithError(res, error);
        return;
      }
      sendJson(res, 200, {
        output: {
          version: VERSION,
          current: VERSION,
          latest: state?.latest ?? null,
          hasUpdate: enabled && !!state && isUpdateStateApplicable(state, VERSION),
          checkedAt: state?.checkedAt ?? null,
        },
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/wallet/parked") {
      await respond(res, async () => {
        // Read-only: this must never touch a mint or the parked list itself,
        // so an operator can inspect stuck tokens before deciding to refund.
        const tokens = inspectParkedTokens(deps.storageAdapter);
        return {
          output: {
            count: tokens.length,
            amounts: tokens.reduce(
              (totals, { amount, unit }) => {
                totals[unit] += amount;
                return totals;
              },
              { sat: 0, msat: 0 },
            ),
            tokens,
          },
        };
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/wallet/status") {
      await respond(res, async () => ({
        output: await buildWalletDetails(deps),
      }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/unlock") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const passphrase = getRequiredStringField(body, "passphrase");
        const message = await deps.walletClient.unlock(passphrase);
        const state = await deps.walletClient.getStatus();
        return { output: { message, state } };
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/wallet/balance") {
      await respond(res, async () => {
        const balances = await deps.walletAdapter.getBalances();
        return {
          output: {
            balances,
            unit: "sat",
            activeMint: deps.walletAdapter.getActiveMintUrl(),
            walletState: "UNLOCKED",
          },
        };
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/wallet/payment-stats") {
      await respond(res, async () => {
        const timeZone = parseSummaryTimeZone(url);
        if (!deps.walletClient.getCashuPaymentStats) {
          throw new WalletHttpError(501, "Payment stats are not supported by this wallet client.");
        }
        const window = parseTimeWindow(url.searchParams.get("window"));
        const tz = Number.parseInt(url.searchParams.get("tz") || "0", 10) || 0;
        const now = Date.now();
        const start = getTimeWindowStart(window, now, tz, timeZone ? createUsageCalendar(timeZone) : undefined);
        return { output: { ...await deps.walletClient.getCashuPaymentStats(start, now), window, start: start ?? null } };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/sweep-offline") {
      await respond(res, async () => {
        if (!deps.walletClient.sweepOfflineSends) {
          throw new WalletHttpError(501, "Offline sweeps are not supported by this wallet client.");
        }
        const body = await readJsonBody(req, maxRequestBytes);
        if (body.minAgeMs !== undefined &&
            (typeof body.minAgeMs !== "number" || !Number.isSafeInteger(body.minAgeMs) || body.minAgeMs < 0)) {
          throw new WalletHttpError(400, "'minAgeMs' must be a non-negative safe integer.");
        }
        for (const field of ["dryRun", "confirmed"]) {
          if (body[field] !== undefined && typeof body[field] !== "boolean") {
            throw new WalletHttpError(400, `'${field}' must be a boolean.`);
          }
        }
        if (body.dryRun !== true && body.confirmed !== true) {
          throw new WalletHttpError(400, "Confirm the offline sweep: unclaimed tokens will be invalidated.");
        }
        let mintUrl: string | undefined;
        if (Object.hasOwn(body, "mintUrl")) {
          try { mintUrl = normalizeOfflineSweepMintUrl(body.mintUrl); }
          catch (error) { throw new WalletHttpError(400, error instanceof Error ? error.message : String(error)); }
        }
        return { output: await deps.walletClient.sweepOfflineSends({
          mintUrl,
          minAgeMs: body.minAgeMs as number | undefined,
          dryRun: body.dryRun === true,
          confirmed: body.confirmed === true,
        }) };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/cleanup") {
      await respond(res, async () => {
        if (!deps.walletClient.cleanupStuckOperations) {
          throw new WalletHttpError(
            501,
            "Wallet cleanup is not supported by this wallet client.",
          );
        }

        const body = await readJsonBody(req, maxRequestBytes);
        if (Object.hasOwn(body, "includeOffline")) {
          throw new WalletHttpError(400, "Cleanup never reclaims offline sends; use /wallet/sweep-offline with explicit confirmation.");
        }
        const result = await deps.walletClient.cleanupStuckOperations({
          mintUrl: optionalStringField(body, "mintUrl"),
          minAgeMs:
            typeof body.minAgeMs === "number" && Number.isFinite(body.minAgeMs)
              ? body.minAgeMs
              : undefined,
          dryRun: body.dryRun === true,
          force: body.force === true,
        });
        return { output: result };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/check-proofs") {
      await respond(res, async () => {
        if (!deps.walletClient.checkProofs) {
          throw new WalletHttpError(
            501,
            "Proof state checks are not supported by this wallet client.",
          );
        }

        const body = await readJsonBody(req, maxRequestBytes);
        if (
          body.timeoutMs !== undefined &&
          (typeof body.timeoutMs !== "number" ||
            !Number.isFinite(body.timeoutMs) ||
            body.timeoutMs <= 0)
        ) {
          throw new WalletHttpError(
            400,
            "'timeoutMs' must be a positive finite number.",
          );
        }
        const result = await deps.walletClient.checkProofs({
          mintUrl: optionalStringField(body, "mintUrl"),
          dryRun: body.dryRun === true,
          timeoutMs: body.timeoutMs as number | undefined,
        });
        return { output: result };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/recover") {
      await respond(res, async () => {
        if (!deps.walletClient.recoverMintQuotes) {
          throw new WalletHttpError(
            501,
            "Mint quote recovery is not supported by this wallet client.",
          );
        }

        const body = await readJsonBody(req, maxRequestBytes);
        const operationIds = optionalStringArrayField(body, "operationIds");
        if (body.includeFailed === true && !operationIds?.length) {
          throw new WalletHttpError(
            400,
            "'includeFailed' requires non-empty 'operationIds'.",
          );
        }
        if (
          body.timeoutMs !== undefined &&
          (typeof body.timeoutMs !== "number" ||
            !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0)
        ) {
          throw new WalletHttpError(
            400,
            "'timeoutMs' must be a positive finite number.",
          );
        }
        const result = await deps.walletClient.recoverMintQuotes({
          operationIds,
          includeFailed: body.includeFailed === true,
          timeoutMs: body.timeoutMs as number | undefined,
        });
        return { output: result };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/recover/operations") {
      await respond(res, async () => {
        if (!deps.walletClient.recoverStuckOperations) {
          throw new WalletHttpError(
            501,
            "Stuck operation recovery is not supported by this wallet client.",
          );
        }
        return { output: await deps.walletClient.recoverStuckOperations() };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/receive/cashu") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const token = getRequiredStringField(body, "token");
        return {
          output: await receiveCashuToken(deps.walletClient, token),
        };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/receive/bolt11") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const amount = getRequiredPositiveNumberField(body, "amount");
        const mintUrl = optionalStringField(body, "mintUrl");
        const { invoice, operationId } = await deps.walletClient.receiveBolt11(
          amount,
          mintUrl,
        );
        return { output: { invoice, operationId, amount, mintUrl } };
      });
      return;
    }

    const mintQuoteMatch = url.pathname.match(/^\/wallet\/receive\/bolt11\/([^/]+)$/);
    if (req.method === "GET" && mintQuoteMatch?.[1]) {
      const operationId = decodeURIComponent(mintQuoteMatch[1]);
      await respond(res, async () => {
        const quote = await deps.walletClient.getMintQuote?.(operationId);
        if (!quote) throw new WalletHttpError(404, "Mint quote not found");
        return { output: quote };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/send/cashu") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const amount = getRequiredPositiveNumberField(body, "amount");
        const mintUrl = optionalStringField(body, "mintUrl");
        if (body.offline !== undefined && typeof body.offline !== "boolean") {
          throw new WalletHttpError(400, "'offline' must be a boolean.");
        }
        const overpayCap = body.overpayCap;
        if (
          overpayCap !== undefined &&
          (typeof overpayCap !== "number" ||
            !Number.isFinite(overpayCap) ||
            overpayCap < 1)
        ) {
          throw new WalletHttpError(
            400,
            "'overpayCap' must be a finite number >= 1.",
          );
        }
        if (body.offline === true) {
          return {
            output: await deps.walletClient.sendCashuOffline(
              amount,
              mintUrl,
              overpayCap === undefined ? undefined : { overpayCap },
            ),
          };
        }
        if (overpayCap !== undefined) {
          throw new WalletHttpError(400, "'overpayCap' requires 'offline: true'.");
        }
        const token = await deps.walletClient.sendCashu(amount, mintUrl);
        return { output: { token, amount, mintUrl } };
      });
      return;
    }

    const markSendSpentMatch = url.pathname.match(
      /^\/wallet\/send\/cashu\/([^/]+)\/mark-spent$/,
    );
    if (req.method === "POST" && markSendSpentMatch?.[1]) {
      await respond(res, async () => ({
        output: await deps.walletClient.markSendSpent(
          decodeURIComponent(markSendSpentMatch[1]!),
        ),
      }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/send/bolt11") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const invoice = getRequiredStringField(body, "invoice");
        const mintUrl = optionalStringField(body, "mintUrl");
        const message = await deps.walletClient.sendBolt11(invoice, mintUrl);
        return { output: { message, invoice, mintUrl } };
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/wallet/mints") {
      await respond(res, async () => {
        const [mints, defaultMint] = await Promise.all([
          deps.walletClient.listMints(),
          deps.walletClient.getDefaultMint(),
        ]);
        return {
          output: {
            mints,
            activeMint: defaultMint,
            defaultMint,
          },
        };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/mints") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const mintUrl = getRequiredStringField(body, "url");
        const message = await deps.walletClient.addMint(mintUrl);
        return { output: { message, url: mintUrl } };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/mints/info") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const mintUrl = getRequiredStringField(body, "url");
        const info = await deps.walletClient.getMintInfo(mintUrl);
        return { output: { url: mintUrl, info } };
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/wallet/mints/default") {
      await respond(res, async () => {
        const defaultMint = await deps.walletClient.getDefaultMint();
        return { output: { defaultMint } };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/mints/default") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const mintUrl = getRequiredStringField(body, "url");
        const message = await deps.walletClient.setDefaultMint(mintUrl);
        return { output: { message, url: mintUrl } };
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/wallet/history") {
      await respond(res, async () => {
        const offsetParam = url.searchParams.get("offset");
        const limitParam = url.searchParams.get("limit");
        const idParam = url.searchParams.get("id")?.trim() || "";
        const types = parseHistoryTypes(url.searchParams.get("type"));
        const offset = offsetParam ? parseInt(offsetParam, 10) || 0 : 0;
        const limit = limitParam ? parseInt(limitParam, 10) || 50 : 50;

        let entries: HistoryEntry[];
        if (idParam) {
          const entry = await deps.walletClient.getHistoryEntryById(idParam);
          entries = entry ? [entry] : [];
        } else if (types.length > 0) {
          entries = await getHistoryByTypes(
            deps.walletClient,
            types,
            offset,
            limit,
          );
        } else {
          entries = await deps.walletClient.getHistory(offset, limit);
        }

        const encoded = entries.map((entry: HistoryEntry) => {
          const base = { ...entry } as Record<string, unknown>;
          if (
            (entry.type === "send" || entry.type === "receive") &&
            entry.token
          ) {
            base.encodedToken = getEncodedToken(entry.token);
          }
          return base;
        });

        return { output: { entries: encoded, offset, limit } };
      });
      return;
    }

    // ── NPC (npubx.cash) Lightning address endpoints ──────────────

    if (req.method === "GET" && url.pathname === "/wallet/npc/address") {
      await respond(res, async () => {
        const info = await deps.walletClient.getNpcAddress();
        return { output: info };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/npc/username") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const username = getRequiredStringField(body, "username");
        const confirm = body.confirm === true;
        const result = await deps.walletClient.setNpcUsername(username, confirm);
        if (!result.success) {
          const pr = result.paymentRequest ?? {};
          const amount = typeof pr.amount === "number" ? pr.amount : 0;
          const mints = Array.isArray(pr.mints) ? pr.mints.join(", ") : "";
          if (confirm) {
            throw new WalletHttpError(
              402,
              `Failed to set username. Required amount: ${amount} SATS. Required mints: ${mints}`,
            );
          }
          throw new WalletHttpError(
            402,
            `Payment required to set username: ${amount} SATS. ` +
              `Use 'routstrd wallet npc username ${username} --confirm' to proceed`,
          );
        }
        return { output: { success: true, username } };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/wallet/npc/sync") {
      await respond(res, async () => {
        await deps.walletClient.syncNpc();
        return { output: { message: "NPC sync completed" } };
      });
      return;
    }

    // ── NWC endpoints ─────────────────────────────────────────────

    if (req.method === "GET" && url.pathname === "/nwc/status") {
      await respond(res, async () => {
        const status = await deps.walletAdapter.getNwcStatus();
        const autoRefill = deps.walletAdapter.getAutoRefillConfig();
        return {
          output: {
            ...status,
            autoRefill: autoRefill
              ? {
                  enabled: autoRefill.enabled,
                  threshold: autoRefill.threshold,
                  amount: autoRefill.amount,
                  cooldownMs: autoRefill.cooldownMs,
                  cooldownMinutes: autoRefill.cooldownMs / 60000,
                }
              : undefined,
          },
        };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/nwc/connect") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const connectionString = getRequiredStringField(body, "connectionString");

        // Reload config and set NWC connection
        const config = await loadDaemonConfig();
        config.nwc = {
          mode: "funding_source",
          connectionString,
          autoRefill: config.nwc?.autoRefill,
        };
        saveDaemonConfig(config);

        // Hot-reload: reconnect the wallet adapter with the new connection string
        await deps.walletAdapter.reconnect(connectionString);

        return {
          output: {
            message: "NWC connection string saved and connected.",
          },
        };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/nwc/disconnect") {
      await respond(res, async () => {
        const config = await loadDaemonConfig();
        if (config.nwc) {
          delete config.nwc.connectionString;
          if (config.nwc.autoRefill) {
            config.nwc.autoRefill.enabled = false;
          }
        }
        saveDaemonConfig(config);

        // Hot-reload: disconnect the wallet adapter
        await deps.walletAdapter.reconnect();

        return {
          output: { message: "NWC disconnected." },
        };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/nwc/fund") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const amount = getRequiredPositiveNumberField(body, "amount");
        const result = await deps.walletAdapter.fundFromNWC(amount);
        if (!result.success) {
          throw new Error(result.error || "NWC funding failed");
        }
        const balances = await deps.walletAdapter.getBalances();
        const activeMint = deps.walletAdapter.getActiveMintUrl();
        const balance = activeMint ? (balances[activeMint] ?? 0) : 0;

        return {
          output: {
            message: `Successfully funded ${amount} sats via NWC`,
            amount,
            balance,
          },
        };
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/nwc/auto-refill") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const enabled = body.enabled === true || body.enabled === "true";

        const config = await loadDaemonConfig();
        if (!config.nwc) {
          config.nwc = { mode: "funding_source" };
        }

        if (enabled) {
          const threshold =
            typeof body.threshold === "number" && body.threshold > 0
              ? body.threshold
              : 500;
          const amount =
            typeof body.amount === "number" && body.amount > 0
              ? body.amount
              : 1000;
          const cooldownMs =
            typeof body.cooldownMs === "number" && body.cooldownMs > 0
              ? body.cooldownMs
              : 300000;

          config.nwc.autoRefill = {
            enabled: true,
            threshold,
            amount,
            cooldownMs,
          };
        } else {
          config.nwc.autoRefill = config.nwc.autoRefill
            ? { ...config.nwc.autoRefill, enabled: false }
            : { enabled: false, threshold: 500, amount: 1000, cooldownMs: 300000 };
        }

        saveDaemonConfig(config);

        return {
          output: {
            message: `Auto-refill ${enabled ? "enabled" : "disabled"}.`,
            autoRefill: {
              ...config.nwc.autoRefill,
              cooldownMinutes: config.nwc.autoRefill.cooldownMs / 60000,
            },
          },
        };
      });
      return;
    }

    // Scheduled refresh job (Nostr events, models, client integrations).
    // The job re-reads this on every tick, so no daemon restart is needed.
    if (req.method === "POST" && url.pathname === "/settings/auto-refresh") {
      await respond(res, async () => {
        const body = await readJsonBody(req, maxRequestBytes);
        const enabled = body.enabled === true || body.enabled === "true";

        const config = await loadDaemonConfig();
        config.autoRefresh = { ...config.autoRefresh, enabled };
        saveDaemonConfig(config);

        return {
          output: {
            message: `Automatic refresh ${enabled ? "enabled" : "disabled"}.`,
            autoRefresh: config.autoRefresh,
          },
        };
      });
      return;
    }

    // SDK automatic model-path selection. Routing reads this per request, so a
    // persisted change applies immediately; GET reports the live value next to
    // the one on disk, which differ only when config.json was hand-edited (that
    // still needs a restart).
    if (url.pathname === "/settings/auto-model-path") {
      if (req.method === "GET") {
        await respond(res, async () => {
          const config = await loadDaemonConfig();

          return {
            output: {
              autoModelPath: settings.autoModelPath,
              configured: config.autoModelPath === true,
            },
          };
        });
        return;
      }

      if (req.method === "POST") {
        await respond(res, async () => {
          const body = await readJsonBody(req, maxRequestBytes);
          const enabled = body.enabled;
          // An explicit setting must not be guessable: a typo'd payload would
          // otherwise silently disable routing behaviour and answer 200.
          if (typeof enabled !== "boolean") {
            throw new WalletHttpError(400, "'enabled' must be a boolean.");
          }

          const config = await loadDaemonConfig();
          const wasEnabled = settings.autoModelPath;
          config.autoModelPath = enabled;
          // Persist first: a write that throws must not change how we route.
          saveDaemonConfig(config);
          settings.autoModelPath = enabled;
          if (enabled && !wasEnabled) {
            // Warm the lookup cache off the request path: enabling the setting
            // must not make the next request pay a cold ranking budget. Start
            // the call inside a promise chain so a synchronous throw is
            // reported instead of failing the toggle after it has persisted.
            void Promise.resolve()
              .then(() => deps.providerManager.warmModelPathCaches())
              .then((results) => {
                logger.log(`[auto-model-path] ${formatModelPathWarmSummary(results)}`);
              })
              .catch((error) => {
                logger.error("[auto-model-path] Model-path warm failed:", error);
              });
          }

          return {
            output: {
              message: `Auto model path ${enabled ? "enabled" : "disabled"}.`,
              autoModelPath: settings.autoModelPath,
              configured: enabled,
            },
          };
        });
        return;
      }
    }

    // ── Local (identity-authored) model-path whitelist ────────────────
    // Mirrors `providers enable|disable|nostr-sync`: the local tier is the
    // operator's intent, the configured author's policy is the default. The
    // GET view always reports the *effective* tier so "my list did nothing"
    // and "there is no list" stay distinguishable.
    if (url.pathname === "/model-paths/policy") {
      if (req.method === "GET") {
        await respond(res, async () => {
          const modelId = url.searchParams.get("model");
          if (!modelId) throw new WalletHttpError(400, "'model' is required.");
          if (!deps.getModelPathPolicySource) {
            throw new WalletHttpError(501, "This daemon does not support policy inspection.");
          }
          const { source, policy } = deps.getModelPathPolicySource(modelId);
          return {
            output: {
              model: modelId,
              source,
              local: source === "local" || source === "unpinned",
              policy: policy ?? null,
              identityConfigured: Boolean(
                (deps.modelManager as any).getIdentityPubkey?.(),
              ),
            },
          };
        });
        return;
      }

      if (req.method === "POST" || req.method === "PATCH") {
        await respond(res, async () => {
          const body = await readJsonBody(req, maxRequestBytes);
          const models = body.models;
          // An explicit write must not be guessable: a typo'd payload would
          // otherwise silently clear every local override.
          if (models === null || typeof models !== "object" || Array.isArray(models)) {
            throw new WalletHttpError(400, "'models' must be an object.");
          }
          const mergeLocal = req.method === "PATCH";
          const remove = body.remove;
          if (
            remove !== undefined &&
            (!Array.isArray(remove) ||
              remove.some((key) => typeof key !== "string" || !key.trim()))
          ) {
            throw new WalletHttpError(400, "'remove' must be an array of model ids.");
          }
          const removed = (remove ?? []) as string[];
          if (mergeLocal && Object.keys(models).length === 0 && removed.length === 0) {
            throw new WalletHttpError(
              400,
              "PATCH requires at least one model to set or remove.",
            );
          }
          if (!deps.setLocalModelPaths) {
            throw new WalletHttpError(501, "This daemon does not support local model paths.");
          }
          if (!(deps.modelManager as any).getIdentityPubkey?.()) {
            throw new WalletHttpError(
              409,
              "No identity configured: set an nsec to author a local model-path whitelist.",
            );
          }
          const applied = await deps.setLocalModelPaths(
            models as Record<string, unknown>,
            { merge: mergeLocal, remove: removed },
          );
          const cleared = Object.keys(models).length === 0 && removed.length === 0;
          const removedOnly = removed.length > 0 && Object.keys(models).length === 0;
          return {
            output: {
              message: cleared
                ? "Local model paths cleared; the configured author's policy applies again."
                : removedOnly
                  ? "Local model path entries removed; the configured author's policy applies again."
                  : "Local model paths saved.",
              models: applied,
              autoModelPath: settings.autoModelPath,
            },
          };
        });
        return;
      }
    }

    if (req.method === "GET" && url.pathname === "/models") {
      try {
        const forceRefresh =
          url.searchParams.get("refresh")?.toLowerCase() === "true";
        // `all=true` (the CLI's `--all`) swaps the curated routstr21 list for
        // every model the enabled providers serve. Only routstr21 ids are
        // guaranteed routable; the rest are what the nodes advertise, which is
        // exactly what a caller looking for an unlisted model wants to see.
        const all = url.searchParams.get("all")?.toLowerCase() === "true";
        const available = all ? deps.getAvailableModels : undefined;
        const models = available
          ? await available(forceRefresh)
          : await deps.getRoutstr21Models(forceRefresh);
        // Image recommendations travel with the catalogue so `routstrd image`
        // needs no second request; absent means no curation source was wired
        // and the client orders by price instead.
        const imageCuration = deps.getImageModelCuration
          ? await deps.getImageModelCuration(forceRefresh)
          : undefined;
        sendJson(res, 200, {
          output: {
            models,
            catalog: available ? "available" : "routstr21",
            ...(imageCuration ? { imageCuration } : {}),
          },
        });
      } catch (error) {
        sendJson(res, 500, { error: toErrorMessage(error) });
      }
      return;
    }

    // Get providers for a specific model
    const modelProvidersMatch = url.pathname.match(/^\/models\/([^\/]+)\/providers$/);
    if (req.method === "GET" && modelProvidersMatch && modelProvidersMatch[1]) {
      try {
        const modelId = decodeURIComponent(modelProvidersMatch[1]);
        // `includeDisabled=true` reports the nodes routing currently excludes
        // too (marked `disabled`). They are hidden by default: a disabled
        // node's price is not one a request can get.
        const includeDisabled =
          url.searchParams.get("includeDisabled")?.toLowerCase() === "true";
        const modelWithProviders = await deps.getModelProviders(
          modelId,
          includeDisabled,
        );
        if (!modelWithProviders) {
          sendJson(res, 404, { error: `Model '${modelId}' not found` });
          return;
        }
        sendJson(res, 200, { output: modelWithProviders });
      } catch (error) {
        sendJson(res, 500, { error: toErrorMessage(error) });
      }
      return;
    }

    // Get the model-path inventory for a specific model
    const modelPathsMatch = url.pathname.match(/^\/models\/([^\/]+)\/paths$/);
    if (req.method === "GET" && modelPathsMatch && modelPathsMatch[1]) {
      try {
        const modelId = decodeURIComponent(modelPathsMatch[1]);
        const view = url.searchParams.get("view");
        if (view !== null && view !== "candidates") {
          sendJson(res, 400, { error: "Unsupported view; omit view for inventory or use view=candidates." });
          return;
        }
        // `refresh=true` drops the SDK's cached path payloads so the inventory
        // is live; routing refetches on its next request as a result.
        const refresh =
          url.searchParams.get("refresh")?.toLowerCase() === "true";
        // `includeDisabled=true` lists the nodes routing currently excludes,
        // flagged `disabled`; hidden by default like the provider table.
        const includeDisabled =
          url.searchParams.get("includeDisabled")?.toLowerCase() === "true";
        const modelPaths = await deps.getModelPaths(
          modelId,
          refresh,
          includeDisabled,
          settings.autoModelPath,
          view === "candidates",
        );
        if (!modelPaths) {
          sendJson(res, 404, { error: `Model '${modelId}' not found` });
          return;
        }
        sendJson(res, 200, { output: modelPaths });
      } catch (error) {
        sendJson(res, 500, { error: toErrorMessage(error) });
      }
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/v1/models") {
      try {
        const forceRefresh =
          url.searchParams.get("refresh")?.toLowerCase() === "true";
        const models = await deps.getRoutstr21Models(forceRefresh);
        sendJson(res, 200, {
          object: "list",
          data: models.map((model) => ({ ...model, object: "model" })),
        });
      } catch (error) {
        sendJson(res, 500, { error: toErrorMessage(error) });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/stop") {
      sendJson(res, 200, { output: "stopping" });
      setTimeout(() => {
        if (deps.shutdown) {
          deps.shutdown();
        } else {
          deps.server.close(() => process.exit(0));
        }
      }, 50);
      return;
    }

    if (req.method === "POST" && url.pathname === "/refund") {
      try {
        const body = await readJsonBody(req, maxRequestBytes);
        const mintUrl = getRequiredStringField(body, "mintUrl");

        // Parked refund tokens are not in the store's pending buckets, so
        // retry them before deciding there is nothing to refund — otherwise a
        // forced refund reports "nothing pending" while funds stay unredeemed.
        const recovered = await recoverRefundTokens();

        const apiKeys = (deps.store.getState().apiKeys || []).length;

        if (apiKeys === 0) {
          sendJson(res, 200, {
            output: {
              message: "No pending tokens to refund",
              results: [],
              recovered,
            },
          });
          return;
        }

        const spender = deps.refundClient.getCashuSpender();
        const results = await spender.refundProviders(mintUrl, true);

        sendJson(res, 200, {
          output: {
            message: `Refunded to ${mintUrl}`,
            pendingTokens: 0,
            apiKeys,
            recovered,
            results: results.map(
              (r: { baseUrl: string; success: boolean }) => ({
                baseUrl: r.baseUrl,
                success: r.success,
              }),
            ),
          },
        });
      } catch (error) {
        logger.error(`Refund error: ${toErrorMessage(error)}`);
        respondWithError(res, error);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/refund/xcashu") {
      try {
        const body = await readJsonBody(req, maxRequestBytes);
        const mintUrl = getRequiredStringField(body, "mintUrl");

        // Same reasoning as POST /refund: parked refund tokens are not xcashu
        // tokens, so this route must recover them too.
        const recovered = await recoverRefundTokens();

        const spender = deps.refundClient.getCashuSpender();
        const results = await spender.refundXcashuTokens(mintUrl);

        sendJson(res, 200, {
          output: {
            message: `Refunded xcashu tokens to ${mintUrl}`,
            recovered,
            results: results.map(
              (r: { baseUrl: string; token: string; success: boolean; error?: string }) => ({
                baseUrl: r.baseUrl,
                token: r.token,
                success: r.success,
                error: r.error,
              }),
            ),
          },
        });
      } catch (error) {
        logger.error(`xcashu refund error: ${toErrorMessage(error)}`);
        respondWithError(res, error);
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/balance") {
      try {
        const balances = await deps.walletAdapter.getBalances();
        sendJson(res, 200, {
          output: {
            balances,
            unit: "sat",
            activeMint: deps.walletAdapter.getActiveMintUrl(),
          },
        });
      } catch (error) {
        respondWithError(res, error);
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/keys/balance") {
      try {
        const walletBalances = await deps.walletAdapter.getBalances();
        const totalWallet = Object.values(walletBalances).reduce<number>(
          (sum, balance) => sum + Number(balance),
          0,
        );

        const apiKeys = deps.store.getState().apiKeys || [];
        const totalApiKeys = apiKeys.reduce(
          (sum: number, k: { balance?: number }) => sum + (k.balance || 0),
          0,
        );

        const keys: Array<{ id: string; name: string; balance: number }> = [
          { id: "wallet", name: "Wallet", balance: totalWallet },
          ...apiKeys.map((k: { baseUrl: string; balance?: number }) => ({
            id: `apikey:${k.baseUrl}`,
            name: `API Key: ${k.baseUrl}`,
            balance: k.balance || 0,
          })),
        ];

        sendJson(res, 200, {
          output: {
            keys,
            total: totalWallet + totalApiKeys,
            unit: "sat",
            apikeysCalled: apiKeys.length,
          },
        });
      } catch (error) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/keys/api") {
      try {
        const apiKeys = deps.storageAdapter.getAllApiKeys() as Array<{
          baseUrl: string;
          key: string;
          balance: number;
          lastUsed: number | null;
        }>;
        const totalApiKeys = apiKeys.reduce(
          (sum: number, k) => sum + (k.balance || 0),
          0,
        );
        sendJson(res, 200, {
          output: {
            apiKeys,
            count: apiKeys.length,
            total: totalApiKeys,
            unit: "sat",
          },
        });
      } catch (error) {
        respondWithError(res, error);
      }
      return;
    }

    // Refund remaining balance to a mint before removing the key.
    const apiKeyDeleteMatch =
      (req.method === "DELETE" || req.method === "POST") &&
      url.pathname === "/keys/api/delete";
    if (apiKeyDeleteMatch) {
      try {
        let baseUrl: string | undefined;
        let mintUrl: string | undefined;
        let force = false;
        const truthyFlag = (value: unknown) =>
          value === true || value === "true" || value === "1";
        if (req.method === "DELETE") {
          baseUrl = url.searchParams.get("baseUrl") || undefined;
          mintUrl = url.searchParams.get("mintUrl") || undefined;
          force = truthyFlag(url.searchParams.get("force"));
        } else {
          const body = await readJsonBody(req, maxRequestBytes);
          baseUrl = getRequiredStringField(body, "baseUrl");
          mintUrl = body.mintUrl as string | undefined;
          force = truthyFlag(body.force);
        }
        if (!baseUrl) {
          sendJson(res, 400, {
            error: "Missing required 'baseUrl' field.",
          });
          return;
        }

        const existing = deps.storageAdapter.getApiKey(baseUrl);
        if (!existing) {
          sendJson(res, 200, {
            output: {
              baseUrl,
              removed: false,
              refunded: false,
              message: `No API key found for ${baseUrl}`,
            },
          });
          return;
        }

        if (!mintUrl) {
          try {
            mintUrl =
              deps.walletAdapter.getActiveMintUrl() ??
              Object.keys(await deps.walletAdapter.getBalances())[0];
          } catch {
            // ignore
          }
        }

        if (!mintUrl && !force) {
          sendJson(res, 409, {
            error: "No mint available. The key was kept. Choose a mint with --mint-url, or pass --force to delete without a refund.",
            output: { baseUrl: existing.baseUrl, removed: false, refunded: false },
          });
          return;
        }

        // Only the SDK can retire the refunded key. Removing by URL on failure
        // can discard unclaimed credit or a replacement key saved during the call.
        let result: RefundResult | undefined;
        if (mintUrl) {
          try {
            const manager = deps.refundClient.getBalanceManager();
            if (!manager) throw new Error("Refund service unavailable");
            result = await manager.refundApiKey({
              mintUrl,
              baseUrl: existing.baseUrl,
              apiKey: existing.key,
              forceRefund: true,
            });
          } catch (error) {
            result = { success: false, message: toErrorMessage(error) };
          }
        }

        const removed = deps.storageAdapter.getApiKey(existing.baseUrl)?.key !== existing.key;
        const refunded = result?.success === true;
        const refundMessage = result?.message ?? (mintUrl ? undefined : "No mint available to refund to");
        const output = {
          baseUrl: existing.baseUrl,
          removed,
          refunded,
          refundMessage,
          refundedAmount: result?.refundedAmount === undefined
            ? undefined
            : Math.floor(result.refundedAmount / 1000),
        };

        if (force && (!refunded || !removed)) {
          // --force is an explicit opt-in to deleting without a confirmed
          // refund. Still never remove a replacement key, and keep a key whose
          // refund claim is unresolved so the payout can be recovered later.
          const stored = deps.storageAdapter.getApiKey(existing.baseUrl);
          if (stored && stored.key === existing.key && stored.refundPendingAt !== undefined) {
            sendJson(res, 409, {
              error:
                "Refund outcome for this key is unresolved; deleting it could strand a payout. Retry the refund instead of --force.",
              output: { ...output, removed: false, refunded: false, refundPending: true },
            });
            return;
          }
          if (stored && stored.key === existing.key && hasPendingTopUp(deps.storageAdapter, existing.baseUrl)) {
            sendJson(res, 409, {
              error:
                "A top-up for this provider is still in progress or awaiting settlement; --force cannot delete the key while funds may still be credited. Wait for the top-up to settle and retry.",
              output: { ...output, removed: false, refunded: false, topUpPending: true },
            });
            return;
          }
          if (stored && stored.key === existing.key) {
            deps.storageAdapter.removeApiKey(existing.baseUrl);
          }
          const removedNow =
            deps.storageAdapter.getApiKey(existing.baseUrl)?.key !== existing.key;
          if (!removedNow) {
            sendJson(res, 502, {
              error: "Could not remove the API key.",
              output: { ...output, removed: false },
            });
            return;
          }
          sendJson(res, 200, {
            output: {
              ...output,
              removed: true,
              forced: true,
              message: refunded
                ? `Removed API key for ${existing.baseUrl}`
                : `Removed API key for ${existing.baseUrl} without a confirmed refund (--force).`,
            },
          });
          return;
        }

        if (!refunded || !removed) {
          const status = removed ? "The original key is no longer stored." : "The key was kept.";
          const message = refunded ? "Refund completed." : "Refund not confirmed.";
          sendJson(res, result?.skipped || refunded ? 409 : 502, {
            error: `${message} ${status}`,
            output,
          });
          return;
        }

        sendJson(res, 200, {
          output: {
            ...output,
            message: `Refunded and removed API key for ${existing.baseUrl}`,
          },
        });
      } catch (error) {
        respondWithError(res, error);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/providers/disable") {
      try {
        const bodyText = await readBody(req, maxRequestBytes);
        const body = bodyText ? JSON.parse(bodyText) : {};
        const indices = body.indices as number[] | undefined;
        const labels = (body.labels as string[] | undefined)
          ?.map((label) => String(label).trim())
          .filter((label) => label.length > 0);

        const hasIndices = Array.isArray(indices);
        const hasLabels = Array.isArray(labels) && labels.length > 0;
        if (!hasIndices && !hasLabels) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error:
                "Missing or invalid target field (expected 'indices': number[] and/or 'labels': string[]).",
            }),
          );
          return;
        }

        const baseUrlsList: string[] = deps.store.getState().baseUrlsList || [];
        // Label matching can await relay evidence. Resolve it before reading
        // manual overrides so concurrent index edits cannot be overwritten.
        const labelMatch = hasLabels
          ? await deps.modelManager.matchProviderUrlsByLabels(labels, baseUrlsList)
          : null;
        const state = deps.store.getState();
        // User-driven disables belong in the *manual* disabled list. The
        // review-based list (setDisabledProviders) is owned by the Nostr
        // kind-38425 review sync, which overwrites it and would otherwise
        // silently re-enable manually-disabled providers. Disabling also
        // clears any manual-enable override for that provider.
        const manuallyDisabledProviders: string[] = [
          ...(state.manuallyDisabledProviders || []),
        ];
        const manuallyEnabledProviders: string[] = [
          ...(state.manuallyEnabledProviders || []),
        ];

        const toDisable: string[] = [];
        const skippedIndices: unknown[] = [];
        // 1) Explicit provider numbers, resolved through the same ordering and
        // numbering `providers list` prints.
        const rows = buildProviderRows(deps);
        for (const idx of indices ?? []) {
          const baseUrl = providerIndexToBaseUrl(rows, idx);
          if (baseUrl === undefined) {
            skippedIndices.push(idx);
            continue;
          }
          if (!manuallyDisabledProviders.includes(baseUrl)) {
            manuallyDisabledProviders.push(baseUrl);
          }
          const enabledPos = manuallyEnabledProviders.indexOf(baseUrl);
          if (enabledPos !== -1) {
            manuallyEnabledProviders.splice(enabledPos, 1);
          }
          if (!toDisable.includes(baseUrl)) toDisable.push(baseUrl);
        }

        // Numbers that resolve to nothing are reported, never guessed at: a
        // bare "0 targeted provider(s)" reads like the disable worked.
        if (hasIndices && !hasLabels && toDisable.length === 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: `No valid indices provided (valid range: ${providerIndexRange(rows)}).`,
              skipped: skippedIndices,
            }),
          );
          return;
        }

        // 2) Review labels: remove user opt-ins. Default labels, other enabled
        // labels and manual overrides can keep matching providers enabled.
        let matchedLabels: string[] = [];
        let unmatchedLabels: string[] = [];
        if (hasLabels && labelMatch) {
          const match = labelMatch;
          matchedLabels = match.matchedLabels;
          unmatchedLabels = match.unmatchedLabels;
          for (const label of labels) {
            deps.modelManager.removeUserEnabledReviewLabel(label);
          }
          for (const baseUrl of match.matchedUrls) {
            if (!toDisable.includes(baseUrl)) toDisable.push(baseUrl);
          }
        }

        // Label policy never changes per-provider manual overrides. Keep index
        // mutations and their replacement writes synchronous after matching.
        if (hasIndices && indices.length > 0) {
          deps.store.getState().setManuallyDisabledProviders(manuallyDisabledProviders);
          deps.discoveryAdapter.setManuallyDisabledProviders(manuallyDisabledProviders);
          deps.store.getState().setManuallyEnabledProviders(manuallyEnabledProviders);
          deps.discoveryAdapter.setManuallyEnabledProviders(manuallyEnabledProviders);
        }

        // Recompute the review verdict so a label-based disable takes effect now.
        const reviewed =
          await deps.modelManager.syncReviewedProvidersFromNostr(baseUrlsList);
        if (reviewed !== null) {
          deps.store.getState().setDisabledProviders(reviewed);
        }

        // Label matches are targets, not proof of an effective policy change.
        // Report current state after sync, including preserved manual overrides.
        const effectiveDisabled = new Set<string>(deps.discoveryAdapter.getDisabledProviders());
        const disabled = toDisable.filter((url) => effectiveDisabled.has(url));
        const remainingEnabled = toDisable.filter((url) => !effectiveDisabled.has(url));
        const parts = [`${disabled.length} targeted provider(s) currently disabled.`];
        if (hasLabels) {
          parts.push(`Review-label opt-out requested: ${labels.join(", ")}. Manual overrides and default labels are preserved.`);
        }
        if (remainingEnabled.length > 0) {
          parts.push(`${remainingEnabled.length} targeted provider(s) remain enabled under the effective policy.`);
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            output: {
              message: parts.join(" "),
              disabled,
              remainingEnabled,
              skipped: skippedIndices,
              matchedUrls: labelMatch?.matchedUrls ?? [],
              enabledLabels:
                deps.modelManager.getUserEnabledReviewLabels?.() ?? [],
              enabledReviewLabels:
                deps.modelManager.getEnabledReviewLabels?.() ?? [],
              ...(matchedLabels.length > 0 ? { matchedLabels } : {}),
              ...(unmatchedLabels.length > 0 ? { unmatchedLabels } : {}),
            },
          }),
        );
      } catch (error) {
        respondRouteFailure(res, error);
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/providers/tee") {
      const tee = { mode: currentTeeMode(deps) };
      sendJson(res, 200, { output: tee });
      return;
    }

    // Enclava routing policy. Changes which providers may be selected and
    // nothing else: no socket, no appraisal, no spending effect. Every later
    // request appraises its own socket; a PASS is socket-bound and cannot
    // authorize later traffic.
    if (req.method === "POST" && url.pathname === "/providers/tee") {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req, maxRequestBytes);
      } catch (error) {
        respondWithError(res, error, 400);
        return;
      }
      // Serialize validation, the local check and persistence with other switches.
      const task = teeTransition.then(() => {
        const mode = TEE_MODES.find((mode) => mode === body?.mode);
        if (!mode) return {
          status: 400,
          payload: {
            error: "mode must be one of off, auto, required",
            error_type: "invalid_request_error",
          },
        };
        return runTeeSwitch(deps, mode, body.force === true);
      });
      teeTransition = task.then(() => undefined, () => undefined);
      const outcome = await task;
      if ("warning" in outcome && outcome.warning) logger.warn(outcome.warning);
      sendJson(res, outcome.status, outcome.payload);
      return;
    }

    if (req.method === "POST" && url.pathname === "/providers/enable") {
      try {
        const bodyText = await readBody(req, maxRequestBytes);
        const body = bodyText ? JSON.parse(bodyText) : {};
        const indices = body.indices as number[] | undefined;
        // Numeric targets are provider indices; everything else is a kind-38425
        // review label (e.g. `sandbox`). Labels are normalised by the SDK.
        const labels = (body.labels as string[] | undefined)
          ?.map((label) => String(label).trim())
          .filter((label) => label.length > 0);

        const hasIndices = Array.isArray(indices);
        const hasLabels = Array.isArray(labels) && labels.length > 0;
        if (!hasIndices && !hasLabels) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error:
                "Missing or invalid target field (expected 'indices': number[] and/or 'labels': string[]).",
            }),
          );
          return;
        }

        const baseUrlsList: string[] = deps.store.getState().baseUrlsList || [];
        // Label matching can await relay evidence. Resolve it before reading
        // manual overrides so concurrent index edits cannot be overwritten.
        const labelMatch = hasLabels
          ? await deps.modelManager.matchProviderUrlsByLabels(labels, baseUrlsList)
          : null;
        const state = deps.store.getState();
        // Re-enabling by index clears the manual disable and records a
        // manual-enable override so the review sync (which disables providers
        // without an lgtm review) does not silently re-disable it.
        const manuallyDisabledProviders: string[] = [
          ...(state.manuallyDisabledProviders || []),
        ];
        const manuallyEnabledProviders: string[] = [
          ...(state.manuallyEnabledProviders || []),
        ];

        const toEnable: string[] = [];
        const enableProvider = (baseUrl: string) => {
          const pos = manuallyDisabledProviders.indexOf(baseUrl);
          if (pos !== -1) {
            manuallyDisabledProviders.splice(pos, 1);
          }
          if (!manuallyEnabledProviders.includes(baseUrl)) {
            manuallyEnabledProviders.push(baseUrl);
          }
          if (!toEnable.includes(baseUrl)) {
            toEnable.push(baseUrl);
          }
        };

        // 1) Explicit provider numbers (e.g. `routstrd providers enable 1 3 6`),
        // resolved through the same ordering and numbering `providers list`
        // prints.
        const rows = buildProviderRows(deps);
        const skippedIndices: unknown[] = [];
        for (const idx of indices ?? []) {
          const baseUrl = providerIndexToBaseUrl(rows, idx);
          if (baseUrl === undefined) {
            skippedIndices.push(idx);
            continue;
          }
          enableProvider(baseUrl);
        }

        // Numbers that resolve to nothing are reported, never guessed at: a
        // bare "0 targeted provider(s)" reads like the enable worked.
        if (hasIndices && !hasLabels && toEnable.length === 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: `No valid indices provided (valid range: ${providerIndexRange(rows)}).`,
              skipped: skippedIndices,
            }),
          );
          return;
        }

        // 2) Review labels (e.g. `routstrd providers enable sandbox`). This is
        // the SDK's label policy, not a per-URL override: the label joins the
        // enabled set, so the review sync keeps every provider whose latest
        // kind-38425 review carries it enabled — including providers discovered
        // later. `sandbox` is off until a user opts it in here.
        let matchedLabels: string[] = [];
        let unmatchedLabels: string[] = [];
        if (hasLabels && labelMatch) {
          const match = labelMatch;
          matchedLabels = match.matchedLabels;
          unmatchedLabels = match.unmatchedLabels;
          for (const label of labels) {
            deps.modelManager.addUserEnabledReviewLabel(label);
          }
          for (const baseUrl of match.matchedUrls) {
            if (!toEnable.includes(baseUrl)) toEnable.push(baseUrl);
          }
        }

        // Label policy never changes per-provider manual overrides. Keep index
        // mutations and their replacement writes synchronous after matching.
        if (hasIndices && indices.length > 0) {
          deps.store.getState().setManuallyDisabledProviders(manuallyDisabledProviders);
          deps.discoveryAdapter.setManuallyDisabledProviders(manuallyDisabledProviders);
          deps.store.getState().setManuallyEnabledProviders(manuallyEnabledProviders);
          deps.discoveryAdapter.setManuallyEnabledProviders(manuallyEnabledProviders);
        }

        // Refresh the identity evidence already tracked for the affected
        // origins, so a node enabled after a withdrawal is re-read before it
        // can be selected. An origin never contacted has no entry yet; its
        // first request primes it. No socket is touched either way.
        if (deps.primeEnclavaProviders) await deps.primeEnclavaProviders();

        // Recompute the review verdict so a label-based enable takes effect
        // now rather than on the next scheduled review pass.
        const reviewed =
          await deps.modelManager.syncReviewedProvidersFromNostr(baseUrlsList);
        if (reviewed !== null) {
          deps.store.getState().setDisabledProviders(reviewed);
        }

        // Label matches are targets, not proof of an effective policy change.
        // Report current state after sync, including preserved manual overrides.
        const effectiveDisabled = new Set<string>(deps.discoveryAdapter.getDisabledProviders());
        const enabled = toEnable.filter((url) => !effectiveDisabled.has(url));
        const remainingDisabled = toEnable.filter((url) => effectiveDisabled.has(url));
        const parts = [`${enabled.length} targeted provider(s) currently enabled.`];
        if (hasLabels) {
          parts.push(`Review-label opt-in requested: ${labels.join(", ")}. Manual overrides and default labels are preserved.`);
        }
        if (remainingDisabled.length > 0) {
          parts.push(`${remainingDisabled.length} targeted provider(s) remain disabled under the effective policy.`);
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            output: {
              message: parts.join(" "),
              enabled,
              remainingDisabled,
              skipped: skippedIndices,
              matchedUrls: labelMatch?.matchedUrls ?? [],
              enabledLabels:
                deps.modelManager.getUserEnabledReviewLabels?.() ?? [],
              enabledReviewLabels:
                deps.modelManager.getEnabledReviewLabels?.() ?? [],
              ...(matchedLabels.length > 0 ? { matchedLabels } : {}),
              ...(unmatchedLabels.length > 0 ? { unmatchedLabels } : {}),
            },
          }),
        );
      } catch (error) {
        respondRouteFailure(res, error);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/providers/nostr-sync") {
      try {
        const bodyText = await readBody(req, maxRequestBytes);
        const body = bodyText ? JSON.parse(bodyText) : {};
        const indices = body.indices as number[] | undefined;

        if (!Array.isArray(indices)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "Missing or invalid 'indices' field (expected number[]).",
            }),
          );
          return;
        }

        const state = deps.store.getState();
        const baseUrlsList: string[] = state.baseUrlsList || [];

        // Provider numbers are resolved through the same ordering and
        // numbering `providers list` prints.
        const rows = buildProviderRows(deps);
        const syncedUrls: string[] = [];
        const skippedIndices: unknown[] = [];
        for (const idx of indices) {
          const baseUrl = providerIndexToBaseUrl(rows, idx);
          if (baseUrl === undefined) {
            skippedIndices.push(idx);
          } else if (!syncedUrls.includes(baseUrl)) {
            syncedUrls.push(baseUrl);
          }
        }

        if (syncedUrls.length === 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: `No valid indices provided (valid range: ${providerIndexRange(rows)}).`,
              skipped: skippedIndices,
            }),
          );
          return;
        }

        // Clearing both manual lists returns the provider to the
        // review-based state: the effective disabled set is the union of
        // disabledProviders (kind-38425 review sync) and the manual lists,
        // so with no manual entries the Nostr review verdict applies again.
        const manuallyDisabledProviders: string[] = [
          ...(state.manuallyDisabledProviders || []),
        ];
        const manuallyEnabledProviders: string[] = [
          ...(state.manuallyEnabledProviders || []),
        ];

        const synced: string[] = [];
        for (const baseUrl of syncedUrls) {
          const disabledPos = manuallyDisabledProviders.indexOf(baseUrl);
          if (disabledPos !== -1) {
            manuallyDisabledProviders.splice(disabledPos, 1);
          }
          const enabledPos = manuallyEnabledProviders.indexOf(baseUrl);
          if (enabledPos !== -1) {
            manuallyEnabledProviders.splice(enabledPos, 1);
          }
          synced.push(baseUrl);
        }

        deps.store.getState().setManuallyDisabledProviders(manuallyDisabledProviders);
        deps.discoveryAdapter.setManuallyDisabledProviders(manuallyDisabledProviders);
        deps.store.getState().setManuallyEnabledProviders(manuallyEnabledProviders);
        deps.discoveryAdapter.setManuallyEnabledProviders(manuallyEnabledProviders);

        // Recompute the review verdict now that the manual overrides are
        // gone. This is load-bearing, not just cosmetic: the SDK's review
        // sync skips manually-enabled providers when it rebuilds the
        // review-disabled set, so a provider that was manually enabled
        // across a review refresh is absent from that set — reading the
        // stale set here would fail OPEN for a review-rejected provider.
        const reviewed =
          await deps.modelManager.syncReviewedProvidersFromNostr(baseUrlsList);
        if (reviewed !== null) {
          deps.store.getState().setDisabledProviders(reviewed);
        }

        // Report each synced provider's resulting state from the discovery
        // adapter (the source the router uses). With both manual lists
        // cleared for these URLs, membership in the adapter's disabled set
        // is exactly the review verdict.
        const reviewDisabled = new Set(
          deps.discoveryAdapter.getDisabledProviders() || [],
        );
        const resulting = synced.map((baseUrl) => ({
          baseUrl,
          disabled:
            reviewDisabled.has(baseUrl) ||
            reviewDisabled.has(normalizeProviderBaseUrl(baseUrl)),
        }));

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            output: {
              message: `Reverted ${synced.length} provider(s) to Nostr review-based state`,
              providers: resulting,
              ...(skippedIndices.length > 0 ? { skipped: skippedIndices } : {}),
            },
          }),
        );
      } catch (error) {
        respondRouteFailure(res, error);
      }
      return;
    }

    // Client management endpoints
    if (req.method === "GET" && url.pathname === "/clients") {
      try {
        const clients = getClientsFromStore(deps.store).map((c) => ({
          id: c.clientId,
          name: c.name,
          apiKey: c.apiKey,
          createdAt: c.createdAt,
          lastUsed: c.lastUsed,
          ownerNpub: c.ownerNpub,
        }));

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            output: {
              clients,
              totalCount: clients.length,
            },
          }),
        );
      } catch (error) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/clients/add") {
      try {
        const bodyText = await readBody(req, maxRequestBytes);
        const body = bodyText ? JSON.parse(bodyText) : {};
        const name = body.name as string | undefined;
        const explicitId = body.id as string | undefined;
        const ownerNpub = body.ownerNpub as string | undefined;

        if (!name || typeof name !== "string" || name.trim() === "") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error:
                "Missing required 'name' field (must be a non-empty string).",
            }),
          );
          return;
        }

        if (!explicitId || typeof explicitId !== "string" || explicitId.trim() === "") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error:
                "Missing required 'id' field (must be a non-empty string).",
            }),
          );
          return;
        }

        const sanitizeId = (value: string) =>
          value
            .toLowerCase()
            .replace(/\s+/g, "-")
            .replace(/[^a-z0-9-]/g, "");

        const clientId = sanitizeId(explicitId);

        if (!clientId) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error:
                "Invalid client id. Must contain alphanumeric characters.",
            }),
          );
          return;
        }

        const existingClients = getClientsFromStore(deps.store);
        const existingClient = existingClients.find(
          (c) => c.clientId === clientId,
        );

        if (existingClient) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: `Client with id '${clientId}' already exists.`,
            }),
          );
          return;
        }

        const apiKey = generateApiKey();
        const newClient = {
          clientId,
          name: name.trim(),
          apiKey,
          createdAt: Date.now(),
          ...(ownerNpub && typeof ownerNpub === "string" ? { ownerNpub } : {}),
        };

        deps.store
          .getState()
          .setClientIds((prev: typeof existingClients) => [
            ...(prev || []),
            newClient,
          ]);

        logger.log(`Added client '${name}' with id '${clientId}'`);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            output: {
              message: `Client '${name}' added successfully`,
              client: {
                id: clientId,
                name: name.trim(),
                apiKey,
                createdAt: newClient.createdAt,
                ownerNpub: newClient.ownerNpub,
              },
            },
          }),
        );
      } catch (error) {
        respondWithError(res, error);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/clients/delete") {
      try {
        const bodyText = await readBody(req, maxRequestBytes);
        const body = bodyText ? JSON.parse(bodyText) : {};
        const id = body.id as string | undefined;

        if (!id || typeof id !== "string" || id.trim() === "") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error:
                "Missing required 'id' field (must be a non-empty string).",
            }),
          );
          return;
        }

        const existingClients = getClientsFromStore(deps.store);
        const index = existingClients.findIndex(
          (c) => c.clientId === id,
        );

        if (index === -1) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: `Client with id '${id}' not found.`,
            }),
          );
          return;
        }

        const removedClient = existingClients[index]!;
        const updatedClients = existingClients.filter(
          (_c: unknown, i: number) => i !== index,
        );

        deps.store.getState().setClientIds(updatedClients);

        logger.log(
          `Deleted client '${removedClient.name}' with id '${id}'`,
        );

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            output: {
              message: `Client '${removedClient.name}' deleted successfully`,
              id,
            },
          }),
        );
      } catch (error) {
        respondWithError(res, error);
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/providers") {
      try {
        const forceRefresh =
          url.searchParams.get("refresh")?.toLowerCase() === "true";

        if (forceRefresh) {
          logger.log("Force-refreshing providers from Nostr and fetching models...");
          await deps.refreshProvidersAndModels();
          // An explicit refresh is the operator saying the cached signed
          // identity may be stale, so prime it again with force. Startup and
          // the scheduled pass keep reusing cached evidence.
          await deps.primeEnclavaProviders?.(true);
        }

        // Unreachable nodes are hidden unless the caller asks for the whole
        // discovered set (`--all`): discovery keeps announcing dead nodes for
        // months, and a node that cannot be reached cannot be routed to
        // either.
        const includeUnreachable = ["1", "true"].includes(
          (url.searchParams.get("all") ?? "").toLowerCase(),
        );
        // Numbered rows, reachable first: the same list (and the same
        // numbers) every write handler resolves indices against.
        const rows = buildProviderRows(deps);

        // Only count disabled providers that are actually in the current list
        // (filter out stale entries from previously disabled providers that are no longer present)
        const activeDisabledCount = rows.filter((p) => p.disabled).length;
        // A manually enabled node stays listed even while it is unreachable:
        // the user asked for it explicitly, so hiding it would silently undo
        // that decision instead of reporting that it is down.
        const providers = includeUnreachable
          ? rows
          : rows.filter(
              (provider) => provider.reachable || provider.manuallyEnabled,
            );

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            output: {
              providers,
              disabledCount: activeDisabledCount,
              totalCount: rows.length,
              reachableCount: rows.filter((p) => p.reachable).length,
              unreachableCount: rows.filter((p) => !p.reachable).length,
              // Nodes the filter dropped; zero when `all=true`.
              hiddenCount: rows.length - providers.length,
              includeUnreachable,
              tee: { mode: currentTeeMode(deps) },
            },
          }),
        );
      } catch (error) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }

    // Providers/models the router is currently skipping. Cooldown state lives
    // in the SdkStore (written by the SDK's ProviderManager); entries that have
    // already expired are filtered out by buildCooldownsOutput.
    if (req.method === "GET" && url.pathname === "/cooldowns") {
      await respond(res, async () => {
        const state = deps.store.getState();
        const stored: StoredCooldownEntry[] = state.providersOnCooldown || [];
        // Failure streaks only exist on SDKs with exponential cooldowns;
        // feature-detect so older stores simply omit the section.
        const streaks = (state as { modelFailureStreaks?: StoredFailureStreak[] })
          .modelFailureStreaks;
        return {
          output: buildCooldownsOutput(
            stored,
            deps.providerManager.getCooldownDurationMs(),
            Date.now(),
            streaks,
          ),
        };
      });
      return;
    }

    // Clear every active cooldown so the router retries all providers now.
    // Also drops the failure strikes (`lastFailed`) and the failed-provider
    // set: those are what turn the next failure into an instant cooldown, so
    // a reset without them would barely change routing behavior.
    if (req.method === "POST" && url.pathname === "/cooldowns/reset") {
      await respond(res, async () => {
        const state = deps.store.getState();
        const stored: StoredCooldownEntry[] = state.providersOnCooldown || [];
        const before = buildCooldownsOutput(
          stored,
          deps.providerManager.getCooldownDurationMs(),
        );
        const providers = [
          ...new Set(before.cooldowns.map((entry) => entry.baseUrl)),
        ].sort();

        deps.providerManager.clearCooldowns();
        deps.providerManager.clearFailureHistory();
        deps.providerManager.resetFailedProviders();

        const message =
          before.count === 0
            ? "No active cooldowns to reset."
            : `Reset ${before.count} cooldown${
                before.count === 1 ? "" : "s"
              } across ${providers.length} provider${
                providers.length === 1 ? "" : "s"
              }`;

        return { output: { message, cleared: before.count, providers } };
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/providers/reviews") {
      try {
        const state = deps.store.getState();
        const baseUrlsList: string[] = state.baseUrlsList || [];

        // Same rows and numbering as `providers list`: `providers reviews`
        // prints these numbers, and a user copies them into `providers
        // enable|disable|nostr-sync`. Reachable nodes first, unreachable last.
        const rows = buildProviderRows(deps);

        // Provider/review index lives in the SDK (same evidence and trust gates
        // as the review sync), so the daemon only maps it for display.
        const { providerNodes, reviewEvents, latestLabelByNode } =
          await deps.modelManager.getProviderReviewIndex();
        const enabledLabels: string[] =
          deps.modelManager.getEnabledReviewLabels?.() ?? [];

        const mapReview = (rv: any) => ({
          eventId: rv.id,
          createdAt: rv.created_at,
          authorPubkey: rv.pubkey,
          nodePubkey: tagValue(rv.tags, "node"),
          label: tagValue(rv.tags, "t") ?? "",
          tags: rv.tags,
        });

        const providers = rows.map((row) => {
          const baseUrl = row.baseUrl;
          const normalized = normalizeProviderBaseUrl(baseUrl);
          const nodePubkeys = Array.from(
            providerNodes.get(normalized) || new Set<string>(),
          );
          const reviews = reviewEvents
            .filter((rv: any) => {
              const node = tagValue(rv.tags, "node");
              return node ? nodePubkeys.includes(node) : false;
            })
            .sort((a: any, b: any) => b.created_at - a.created_at)
            .map(mapReview);
          // Latest label of each advertising node, and which of those the
          // current policy actually enables (defaults ∪ user opt-ins).
          const labels = nodePubkeys
            .map((pk) => latestLabelByNode.get(pk))
            .filter((label): label is string => Boolean(label));
          return {
            index: row.index,
            baseUrl,
            disabled: row.disabled,
            nodePubkeys,
            labels,
            reviewCount: reviews.length,
            reviews,
          };
        });

        // Review events that reference a node pubkey we could not map back to
        // any currently-known provider URL (kept for completeness).
        const knownNodePubkeys = new Set<string>();
        for (const set of providerNodes.values()) {
          for (const pk of set) knownNodePubkeys.add(pk);
        }
        const unmatchedReviews = reviewEvents
          .filter((rv: any) => {
            const node = tagValue(rv.tags, "node");
            return node ? !knownNodePubkeys.has(node) : false;
          })
          .sort((a: any, b: any) => b.created_at - a.created_at)
          .map(mapReview);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            output: {
              providers,
              unmatchedReviews,
              enabledLabels,
              totalCount: baseUrlsList.length,
              reviewEventCount: reviewEvents.length,
            },
          }),
        );
      } catch (error) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/usage") {
      try {
        const npubFilter = url.searchParams.get("npub")?.trim();
        const clients = npubFilter ? getClientsFromStore(deps.store) : undefined;
        const clientFilter = npubFilter
          ? clients!
              .filter((c) => c.ownerNpub === npubFilter)
              .map((c) => c.clientId)
          : undefined;
        // An unmatched owner is an empty selection, not an unfiltered query.
        const rows = clientFilter?.length === 0
          ? []
          : await deps.usageTrackingDriver.list({
              limit: parseLimit(url.searchParams.get("limit")),
              ...(clientFilter ? { clients: clientFilter } : {}),
            });
        // Session IDs are for local accounting only; this route does not authorize access to them.
        const output = rows.map(({ sessionId: _sessionId, ...row }) => row);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ output }));
      } catch (error) {
        sendJson(res, 500, { error: toErrorMessage(error) });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/usage/summary") {
      try {
        const tz = Number.parseInt(url.searchParams.get("tz") || "0", 10) || 0;
        const window = parseTimeWindow(url.searchParams.get("window"));
        const timeZone = parseSummaryTimeZone(url);
        const npubFilter = url.searchParams.get("npub")?.trim();
        const clients = getClientsFromStore(deps.store);
        const clientFilter = npubFilter
          ? clients
              .filter((c) => c.ownerNpub === npubFilter)
              .map((c) => c.clientId)
          : undefined;
        const summary = await getUsageSummary(deps.usageTrackingDriver, clients, tz, clientFilter, window, timeZone);
        sendJson(res, 200, { output: summary });
      } catch (error) {
        respondWithError(res, error);
      }
      return;
    }

    if (req.method === "GET" && (url.pathname === "/requests" || url.pathname.startsWith("/requests/"))) {
      try {
        const driver = deps.requestLifecycleDriver;
        if (!driver) { sendJson(res, 503, { error: "Lifecycle storage unavailable." }); return; }
        if (url.pathname === "/requests") {
          const time = (key: string) => {
            const raw = url.searchParams.get(key);
            if (raw === null) return undefined;
            const value = Number(raw);
            if (!Number.isFinite(value)) throw new Error(`Invalid ${key} timestamp.`);
            return value;
          };
          const outcome = url.searchParams.get("outcome") || undefined;
          if (outcome && !["in_progress", "succeeded", "failed", "aborted", "interrupted"].includes(outcome)) {
            sendJson(res, 400, { error: "Invalid outcome." }); return;
          }
          const entries = await driver.list({
            limit: parseLimit(url.searchParams.get("limit")), before: time("before"), after: time("after"),
            outcome: outcome as any, modelId: url.searchParams.get("modelId") || undefined,
            baseUrl: url.searchParams.get("baseUrl") || undefined, clientId: url.searchParams.get("clientId") || undefined,
          });
          sendJson(res, 200, { output: entries });
        } else {
          const trace = await driver.getTrace(decodeURIComponent(url.pathname.slice("/requests/".length)));
          sendJson(res, trace ? 200 : 404, trace ? { request: trace.request, attempts: trace.attempts, events: trace.events } : { error: "Request not found." });
        }
      } catch (error) { sendJson(res, 400, { error: toErrorMessage(error) }); }
      return;
    }

    if (
      req.method !== "POST" &&
      !url.pathname.startsWith("/clients") &&
      !url.pathname.startsWith("/keys/api")
    ) {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Only POST is supported." }));
      return;
    }

    if (!shouldTrackRequestLifecycle(req.method || "GET", url.pathname) || /^\/(?:v1\/)?(?:status|version|clients|cooldowns|settings|nwc|stop)(?:\/|$)/.test(url.pathname)) {
      sendJson(res, 404, { error: "Unknown endpoint." });
      return;
    }

    // Only the final provider-proxy POST branch is eligible. Metadata/admin
    // routes above never allocate a lifecycle (including their validation errors).
    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    const onClose = () => { if (!res.writableFinished) onAbort(); };
    req.once("aborted", onAbort);
    res.once("close", onClose);
    const cleanup = () => {
      req.removeListener("aborted", onAbort);
      res.removeListener("close", onClose);
    };
    res.once("finish", cleanup);
    res.once("close", cleanup);
    const lifecycle = await beginRequestLifecycle({
      driver: deps.requestLifecycleDriver,
      ownerInstanceId: deps.lifecycleOwnerInstanceId,
      method: req.method || "POST", path: url.pathname,
      clientId: getClientIdFromRequest(req, deps.store) || "unknown",
      callerRequestId: typeof req.headers["x-request-id"] === "string" ? req.headers["x-request-id"] : undefined,
      mode: deps.mode, logger: makeSdkLogger("lifecycle"),
    });
    res.setHeader("x-routstr-sdk-request-id", lifecycle.requestId);
    const reqLogger = makeSdkLogger(`req:${lifecycle.requestId}`);
    let handedToSdk = false;
    let finalize: (() => Promise<number>) | undefined;
    let attemptStarted = false;
    const sdkLifecycle = {
      ...lifecycle,
      beginAttempt: (input: Parameters<typeof lifecycle.beginAttempt>[0]) => {
        attemptStarted = true;
        return lifecycle.beginAttempt(input);
      },
    };
    const finishLocal = async (httpStatus: number, errorMessage: string) => {
      const aborted = abortController.signal.aborted;
      await lifecycle.finish({ outcome: aborted ? "aborted" : "failed", httpStatus: aborted ? undefined : httpStatus, errorMessage: aborted ? "Request aborted." : errorMessage });
    };

    // Confidential upstream is opt-in per request; the node never sees the
    // prompt or response. Fail closed: a request that asks for it is refused
    // here, never sent on the plain path, when it cannot run confidentially,
    // and so is one whose opt-in header carries any other value.
    const optIn = parseConfidentialOptIn(req.headers[CONFIDENTIAL_OPT_IN_HEADER]);
    const wantsConfidential = optIn.kind === "confidential";
    const refuse = async (status: number, error: string) => {
      await finishLocal(status, error);
      sendJson(res, status, { error });
    };
    if (optIn.kind === "invalid") return refuse(400, optIn.error);
    if (wantsConfidential) {
      if (deps.confidentialUpstream?.enabled !== true) {
        return refuse(
          400,
          "x-routstr-verify: confidential requested, but confidentialUpstream is not enabled in the routstrd config.",
        );
      }
      if (!isConfidentialPath(url.pathname)) {
        return refuse(
          400,
          "Confidential requests support only POST /v1/chat/completions, /v1/images/generations and /v1/image/generate.",
        );
      }
      // A reuse scope that cannot be used as given is refused, never
      // dropped: dropping it would widen the scope the caller asked for.
      const scope = parseConfidentialReuseScope(req);
      if (scope.kind === "invalid") return refuse(400, scope.error);
      // A kept-alive socket outlives the drain: a request started on it now
      // could be cut by the exit, and the node would charge it.
      if (deps.isStopping?.()) {
        res.setHeader("Connection", "close");
        return refuse(503, "routstrd is stopping; send the request again once it runs.");
      }
    }

    let requestBody: unknown = {};
    try {
      requestBody = await readJsonBody(req, maxRequestBytes);
    } catch (error) {
      // A chunked upload declares no length, so an oversized one is only
      // detectable here — after the lifecycle row exists. Finish it as the
      // 413 it is rather than the 400 path below, which would mislabel a
      // size refusal as malformed JSON.
      if (isRequestBodyTooLarge(error)) {
        await finishLocal(413, error.message);
        if (!res.destroyed) sendRequestBodyTooLarge(res, error);
        return;
      }
      await finishLocal(400, "Invalid JSON body.");
      if (res.destroyed) return;
      sendJson(res, 400, {
        error: "Invalid JSON body.",
        details: toErrorMessage(error),
      });
      return;
    }

    const bodyObj = requestBody && typeof requestBody === "object" && !Array.isArray(requestBody)
      ? requestBody as Record<string, unknown> : {};
    const modelId = typeof bodyObj.model === "string" ? bodyObj.model : "";

    if (!modelId) {
      await finishLocal(400, "Missing required model field.");
      sendJson(res, 400, { error: "Missing required 'model' field." });
      return;
    }

    await lifecycle.updateRequest({ modelId, stream: bodyObj.stream === true });

    // Cap the completion budget when the client does not set an output token
    // limit. Without this, the SDK prices at the provider's worst-case
    // max_completion_cost, which varies widely across providers (2.3× for
    // kimi-k3) and balloons during provider failover. Chat/completions get
    // max_completion_tokens (the OpenAI-standard field; reasoning models
    // reject the legacy max_tokens); the OpenAI Responses API uses
    // max_output_tokens. Endpoints that do not define those fields (e.g.
    // /v1/systemone) are forwarded verbatim — injecting one makes a strict
    // upstream answer 400.
    applyDefaultOutputTokenLimit(url.pathname, bodyObj, deps.maxTokens);

    const forcedProvider: string | undefined =
      url.searchParams.get("provider") ||
      (req.headers["x-routstr-provider"] as string | undefined) ||
      deps.provider ||
      undefined;

    const confidentialConfig = deps.confidentialUpstream;
    const confidential =
      wantsConfidential && confidentialConfig
        ? {
            trustedHosts: confidentialConfig.trusted_hosts ?? [],
            nodePubkeys: confidentialConfig.node_pubkeys,
            // Without configured pins, the keys that announced the node's URL
            // on Nostr: the offer must then be signed by the key that
            // announced the URL it is served from.
            // Only an absent or literal `true` setting pins from the
            // announcement; anything else (`false`, `"false"`, …) requires
            // the configured `node_pubkeys`.
            ...(confidentialConfig.pin_from_announcement !== undefined &&
            confidentialConfig.pin_from_announcement !== true
              ? {}
              : { nodePubkeysFor: (baseUrl: string) => announcedNodePubkeys(deps, baseUrl) }),
            proverPath: confidentialConfig.prover_path,
            ...(confidentialConfig.allow_insecure_transport === true
              ? { allowInsecureTransport: true }
              : {}),
            http: confidentialFraming(confidentialConfig.http),
            maxConnectionDepositMsat: confidentialMaxDeposit(confidentialConfig),
            // `onRequest` runs for this request only, so its line carries the
            // request's `[req:<id>]` prefix (a bare `logger.log` would leave it
            // out of `logs -i <id>`). The pool's own `log` stays on the daemon
            // logger: the SDK keeps one pool per process, and each request's
            // options replace the last ones, so a request's logger there would
            // label later background lines (idle closes, pre-warming for other
            // keys) with whichever request came last.
            prewarm: confidentialPrewarmOptions(confidentialConfig.prewarm),
            http2: confidentialHttp2Options(confidentialConfig.http2, (m) => reqLogger.log(m)),
            // Which requests may share a connection to the provider (per request).
            reuseScope: confidentialReuseScope(confidentialConfig.http2?.reuse, req),
            padBucket: confidentialPadBucket(confidentialConfig),
            onNodeProtocolOutdated: noteOutdatedNode,
            // A connection keeps the sink it was opened with and warns when it
            // ends (its deposit outcome), after later requests on it or as a
            // spare another request claimed: the daemon logger, like the pool's log.
            onWarning: confidentialWarningSink(),
          }
        : undefined;

    // Convert req.headers to Record<string, string>
    const incomingHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") {
        incomingHeaders[key] = value;
      } else if (Array.isArray(value) && value.length > 0) {
        incomingHeaders[key] = value[0]!;
      }
    }

    const sessionId = readSessionIdentity(incomingHeaders, bodyObj);

    try {
      // Discovery is shared: cancel this waiter, not the shared bootstrap.
      await new Promise<void>((resolve, reject) => {
        const signal = abortController.signal;
        const aborted = () => { signal.removeEventListener("abort", aborted); reject(new Error("Request aborted.")); };
        if (signal.aborted) { aborted(); return; }
        signal.addEventListener("abort", aborted, { once: true });
        deps.ensureProvidersBootstrapped().then(
          () => { signal.removeEventListener("abort", aborted); resolve(); },
          (error) => { signal.removeEventListener("abort", aborted); reject(error); },
        );
      });

      // Provider nodes accept an endpoint with or without a leading `/v1`, but
      // they forward the caller's spelling to their own upstream, and some
      // upstreams serve only the versioned route. Normalize at the last hop
      // routstrd controls, so every client spelling reaches the same upstream
      // URL. `url.pathname` stays untouched: the ingress matches its own
      // routes against it.
      const forwardedPath = ensureV1Prefix(url.pathname);
      reqLogger.log(
        forwardedPath === url.pathname
          ? `Routing request with path: ${url.pathname}`
          : `Routing request with path: ${url.pathname} (forwarding as ${forwardedPath})`,
      );

      handedToSdk = true;
      const response = await (deps.routeRequests ?? routeRequests)({
        lifecycle: sdkLifecycle, requestLifecycleDriver: deps.requestLifecycleDriver, signal: abortController.signal,
        modelId,
        requestBody,
        path: forwardedPath,
        forcedProvider,
        autoModelPath: settings.autoModelPath,
        ...(confidential ? { confidential } : {}),
        headers: incomingHeaders,
        client: deps.refundClient,
        walletAdapter: deps.walletAdapter,
        storageAdapter: deps.storageAdapter,
        discoveryAdapter: deps.discoveryAdapter,
        modelManager: deps.modelManager,
        debugLevel: "DEBUG",
        // Per-request identity travels on the call; the usage driver,
        // provider manager and log sink are the client's (F2), so they are
        // deliberately not repeated here.
        sessionId,
        logger: reqLogger,
        ...(deps.routstrPubkey ? { routstrPubkey: deps.routstrPubkey } : {}),
        ...(deps.routstrModelsPubkey
          ? { routstrModelsPubkey: deps.routstrModelsPubkey }
          : {}),
      });

      if (abortController.signal.aborted || res.destroyed) {
        await response.body?.cancel().catch(() => {});
        const finalize = (response as any).finalize;
        if (finalize) await finalize();
        return;
      }

      // Bridge the Web `Response` to the Node `ServerResponse`: status +
      // headers + pipe(body → res). Hop-by-hop headers are dropped (see
      // HOP_BY_HOP_HEADERS) so Node computes correct framing for THIS
      // connection.
      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) return;
        res.setHeader(key, value);
      });

      finalize = (response as any).finalize as typeof finalize;

      if (!response.body) {
        res.end();
        if (finalize) {
          try {
            await finalize();
          } catch (err) {
            reqLogger.error(`finalize error: ${toErrorMessage(err)}`);
          }
        }
        return;
      }

      const nodeReadable = Readable.fromWeb(response.body as any);
      const cancelBody = () => nodeReadable.destroy();
      abortController.signal.addEventListener("abort", cancelBody, { once: true });
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        res.once("finish", finish);
        res.once("close", () => { nodeReadable.destroy(); finish(); });
        res.once("error", fail);
        // A body error rejects; the catch below answers with an error status
        // when nothing was written yet, and otherwise destroys the response,
        // so a stream the SDK aborts after its first byte (a confidential
        // settlement check that failed: proof, receipt, usage or cost) never
        // ends cleanly.
        nodeReadable.once("error", fail);
        nodeReadable.pipe(res);
      });

      abortController.signal.removeEventListener("abort", cancelBody);
      if (finalize) {
        try {
          await finalize();
        } catch (err) {
          reqLogger.error(`finalize error: ${toErrorMessage(err)}`);
        }
      }
      return;
    } catch (error) {
      // A stream that failed half-way still has its accounting to finish
      // (the success paths above await it themselves). Never before the answer.
      void finalize?.().catch((err) => reqLogger.error(`finalize error: ${toErrorMessage(err)}`));
      const message = error instanceof Error ? error.message : String(error);
      const nodeRequestId = (error as { nodeRequestId?: unknown })?.nodeRequestId;
      if (!res.headersSent && typeof nodeRequestId === "string") res.setHeader("x-routstr-request-id", nodeRequestId);
      reqLogger.error(`Error: ${message}${describeCause(error)}`);
      const notEligible = isEnclavaNotEligibleError(error);
      const appraisalFailed = isEnclavaPrewriteError(error);
      const topUpUnresolved = isProviderTopUpUnresolvedError(error);
      const insufficientBalance = isInsufficientBalanceError(error);
      if (!handedToSdk) {
        await finishLocal(notEligible || topUpUnresolved ? 409 : appraisalFailed ? 502 : insufficientBalance ? 402 : 500,
          "Local inference preparation failed.");
      }
      if (res.headersSent || res.destroyed) { res.destroy(); return; }

      if (notEligible) {
        // Handing a request to the SDK is not an attempt: provider selection
        // and the per-attempt guard can reject it before opening a socket.
        if (attemptStarted) {
          sendJson(res, 500, {
            error: "Provider selection disagreed with the Enclava routing policy.",
            error_type: "internal_not_eligible",
            request_id: lifecycle.requestId,
          });
        } else {
          sendJson(res, 409, {
            error: message,
            error_type: "tee_not_eligible",
            mode: error.mode,
            reason: error.reason,
            baseUrl: error.baseUrl,
          });
        }
        return;
      }

      if (appraisalFailed && error.code.startsWith("ENCLAVA_PROOF_")) {
        sendJson(res, 502, {
          error: "Could not obtain a usable TEE proof; no inference was sent on this attempt.",
          error_type: "tee_proof_failed",
          code: error.code,
        });
        return;
      }
      // The relays did not answer this pass, so the stored listing is unknown
      // rather than absent: nothing was sent, and the next attempt may succeed.
      // Until `@routstr/sdk` is pinned to a version that emits this code, compare
      // as a string so the daemon type-checks against the older union.
      if (appraisalFailed && (error.code as string) === "ENCLAVA_IDENTITY_UNCONFIRMED") {
        res.setHeader("retry-after", "5");
        sendJson(res, 503, {
          error: "TEE provider identity could not be re-confirmed at the relays; nothing was sent.",
          error_type: "tee_identity_unconfirmed",
          code: error.code,
          retryable: true,
          request_id: lifecycle.requestId,
        });
        return;
      }
      if (appraisalFailed) {
        sendJson(res, 502, {
          error: "TEE appraisal failed; this request sent nothing on the failed provider operation.",
          error_type: "tee_appraisal_failed",
          code: error.code,
        });
        return;
      }

      if (topUpUnresolved) {
        sendJson(res, 409, { error: message, error_type: "provider_topup_unresolved" });
        return;
      }

      if (insufficientBalance) {
        sendJson(res, 402, {
          error: message,
          error_type: "insufficient_balance",
          required: error.required,
          available: error.available,
          maxMintBalance: error.maxMintBalance,
          maxMintUrl: error.maxMintUrl,
        });
        return;
      }

      const confidential = confidentialErrorStatus(error);
      if (confidential) {
        res.writeHead(confidential.status, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ error: message, error_type: confidential.code, request_id: lifecycle.requestId }),
        );
        return;
      }

      // Anything reaching here is unstructured: an unclassified transport or
      // runtime failure, not a provider envelope. Never hand those to a client
      // verbatim — `message` is whatever the runtime's fetch threw, e.g.
      //   ECONNRESET: The socket connection was closed unexpectedly. For more
      //   information, pass `verbose: true` in the second argument to fetch()
      // which leaks internals, reads like an OpenAI-compatible error but is
      // not one, and (worse) made a transient upstream socket reset look like
      // a caller bug. The raw text stays in the daemon log under `req:<id>`;
      // the client gets a stable, machine-readable contract plus the request id
      // needed to find the detail:
      //   - 502 upstream_unavailable: the request was handed to the SDK, i.e. a
      //     provider was involved. Retryable; the SDK already exhausts its own
      //     retries/failover before throwing this.
      //   - 500 local_preparation_failed: it failed before any provider was
      //     involved (discovery bootstrap, provider selection, etc.).
      const upstreamFailure = handedToSdk;
      res.writeHead(upstreamFailure ? 502 : 500, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: upstreamFailure
            ? "Upstream provider request failed."
            : "Local inference preparation failed.",
          error_type: upstreamFailure
            ? "upstream_unavailable"
            : "local_preparation_failed",
          request_id: lifecycle.requestId,
        }),
      );
    }
  };
}

/**
 * The SDK's typed confidential errors as HTTP statuses: a request the
 * confidential path cannot take is the caller's (400); a failed proof,
 * receipt or session is the node's or provider's (502). Matched by shape,
 * since the error may cross bundle boundaries.
 */
export function confidentialErrorStatus(error: unknown): { status: number; code: string } | undefined {
  // Every SDK subclass sets its own `name`, so match the stable `code`.
  const e = error as { code?: unknown } | null;
  if (!e || !(error instanceof Error) || typeof e.code !== "string") return undefined;
  if (CONFIDENTIAL_CALLER_CODES.has(e.code)) return { status: 400, code: e.code };
  // A node refusal for the credential's balance, authorization or rate
  // keeps the node's status, so a caller can tell it from a failed node.
  if (e.code === "request_refused") {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && REFUSAL_STATUSES_KEPT.has(status)) return { status, code: e.code };
  }
  if (CONFIDENTIAL_UPSTREAM_CODES.has(e.code)) return { status: 502, code: e.code };
  return undefined;
}

/** Node statuses of a `request_refused` answered as they are (the rest: 502). */
const REFUSAL_STATUSES_KEPT = new Set([401, 402, 403, 429]);
/** A request the confidential path cannot take. */
const CONFIDENTIAL_CALLER_CODES = new Set([
  "unsupported_endpoint",
  "offer_no_images",
  "not_configured",
  "pinned_parameter",
  // No node offers the model confidentially (or the pinned one does not).
  "no_confidential_provider",
]);
/** The node's offer, connection, proofs or receipt failed (the SDK's other codes). */
const CONFIDENTIAL_UPSTREAM_CODES = new Set([
  "offer_unavailable",
  "offer_malformed",
  "offer_bad_signature",
  "offer_unpinned",
  "offer_pin_mismatch",
  "offer_unsupported_version",
  // No node can serve the request: the ones that offer the model still run
  // an older protocol (routstr-confidential §11). The message names it.
  "node_protocol_outdated",
  // The node runs a newer protocol than this daemon: update routstrd.
  "upgrade_required",
  // cu-2pc and the node's sidecar are of different releases.
  "twopc_version_mismatch",
  "request_refused",
  // The node announced a larger reservation than the signed offer and the
  // model's listing allow; nothing was sent to the provider.
  "reservation_above_ceiling",
  "trusted_host_rejected",
  "session_protocol",
  "session_rejected",
  "prover_failed",
  "prover_missing",
  "receipt_verification",
  "response_verification",
  "timeout",
  // The provider's connection broke before the answer was complete: charged.
  "upstream_lost",
]);

/** `confidentialUpstream.http` → the SDK's framing choice (anything else: `auto`). */
export function confidentialFraming(value: unknown): "auto" | "2" | "1.1" {
  return value === "2" || value === "1.1" ? value : "auto";
}

/** The largest connection deposit accepted (msat); 0 is a value. */
export function confidentialMaxDeposit(
  cfg: NonNullable<RoutstrdConfig["confidentialUpstream"]>
): number | undefined {
  const v = cfg.maxConnectionDepositMsat;
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

/**
 * `confidentialUpstream.padBucket` → the SDK's body-size bucket: an integer of
 * at least 16 bytes, or `"pow2"`. Off when unset; any other value also leaves
 * it off (the SDK would refuse every request with it), with one warning.
 */
export function confidentialPadBucket(
  cfg: NonNullable<RoutstrdConfig["confidentialUpstream"]>
): number | "pow2" | undefined {
  const v = cfg.padBucket as unknown;
  if (v === undefined || v === "pow2") return v;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 16) return v;
  // Said once per value: a user who meant to pad would otherwise not know.
  const shown = JSON.stringify(v) ?? String(v);
  if (shown !== badPadBucketLogged) {
    badPadBucketLogged = shown;
    logger.warn(`[confidential] padBucket ${shown} is not an integer of at least 16 or "pow2": bodies are not padded`);
  }
  return undefined;
}
let badPadBucketLogged: string | undefined;

/** Where the SDK's connection warnings go: one line at warn level. */
export function confidentialWarningSink(
  warn: (...args: unknown[]) => void = (...args) => logger.warn(...args)
): (message: string) => void {
  return (message) => warn(`[confidential] ${String(message).replace(/\s*[\r\n]+\s*/g, " ").trim()}`);
}

/**
 * The reuse scope of a request (`confidentialUpstream.http2.reuse`):
 * `per-client` (default, and for any unknown value: the narrower scope)
 * derives it from the local caller, its API key or without one its address,
 * so two local clients never share a connection to the provider; `shared`
 * and `none` name no scope. Only a hash leaves this function.
 */
export function confidentialReuseScope(
  reuse: unknown,
  req: { headers: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }
): string | undefined {
  if (reuse === "none") return undefined;
  // A caller may narrow the scope further (one conversation, one task):
  // `x-routstr-reuse-scope` partitions within the client's (or, under
  // `shared`, the daemon's) connections. It can never widen one.
  const raw = req.headers["x-routstr-reuse-scope"];
  const own = typeof raw === "string" && raw.length > 0 && raw.length <= 256 ? raw : undefined;
  const narrow = own === undefined ? "" : `\0scope\0${own}`;
  if (reuse === "shared") {
    return own === undefined
      ? undefined
      : `scope-${createHash("sha256").update(`routstrd-reuse-scope${narrow}`).digest("hex").slice(0, 32)}`;
  }
  const auth = req.headers.authorization;
  const bearer = typeof auth === "string" ? auth.match(/^Bearer\s+(.+)$/i)?.[1] : undefined;
  const apiKey = bearer ?? req.headers["x-api-key"];
  const who =
    typeof apiKey === "string" && apiKey.length > 0
      ? `key\0${apiKey}`
      : `addr\0${req.socket?.remoteAddress ?? "unknown"}`;
  return `client-${createHash("sha256").update(`routstrd-reuse-scope\0${who}${narrow}`).digest("hex").slice(0, 32)}`;
}

/** When each node's outdated protocol was last logged. */
const outdatedNodeLogged = new Map<string, number>();
const OUTDATED_LOG_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * A node offered an older confidential protocol than this daemon speaks: it
 * is not used for confidential requests. Logged once per node per day.
 * Returns whether this call logged.
 */
export function noteOutdatedNode(baseUrl: string, nodeVersion: number, now = Date.now()): boolean {
  const node = baseUrl.replace(/\/$/, "");
  const last = outdatedNodeLogged.get(node);
  if (last !== undefined && now - last < OUTDATED_LOG_EVERY_MS) return false;
  outdatedNodeLogged.set(node, now);
  logger.log(
    `[confidential] node_protocol_outdated: ${node} offers routstr-confidential v${nodeVersion}, this daemon speaks v3; ` +
      "the node is not used for confidential requests until it is updated (logged once per day)",
  );
  return true;
}

/**
 * routstrd's `confidentialUpstream.http2` block → the SDK's `http2` options
 * (the pool of framing-"2" connections).
 */
export function confidentialHttp2Options(
  cfg: NonNullable<RoutstrdConfig["confidentialUpstream"]>["http2"],
  requestLog: (message: string) => void = (message) => logger.log(message)
): {
  reuse: "shared" | "none";
  maxConnectionsPerKey?: number;
  maxConnections?: number;
  maxIdleMs?: number;
  maxRequestsPerConnection?: number;
  log: (message: string) => void;
  onRequest: (stats: object) => void;
} {
  const count = (v: unknown) =>
    typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined;
  const seconds =
    typeof cfg?.maxIdleSeconds === "number" && Number.isFinite(cfg.maxIdleSeconds) && cfg.maxIdleSeconds > 0
      ? cfg.maxIdleSeconds
      : undefined;
  return {
    // `per-client` is `shared` within a client's scope (`confidentialReuseScope`).
    reuse: cfg?.reuse === "none" ? "none" : "shared",
    maxConnectionsPerKey: count(cfg?.maxConnections),
    maxConnections: count(cfg?.maxTotal),
    maxIdleMs: seconds !== undefined ? Math.max(seconds, 1) * 1000 : undefined,
    maxRequestsPerConnection: count(cfg?.maxRequestsPerConnection),
    log: (message: string) => logger.log(message),
    // Where each request ran and what it cost on the wire (no content, no credentials).
    onRequest: (stats: object) => requestLog(`[confidential] request ${JSON.stringify(stats)}`),
  };
}

/**
 * routstrd's `confidentialUpstream.prewarm` block → the SDK's pre-warm
 * options (undefined = pre-warming off). On by default.
 */
export function confidentialPrewarmOptions(
  cfg: NonNullable<RoutstrdConfig["confidentialUpstream"]>["prewarm"]
):
  | {
      enabled: boolean;
      activityWindowMs?: number;
      maxTotal?: number;
      maxAgeMs?: number;
      maxDepositMsat?: number;
    }
  | undefined {
  if (cfg?.enabled === false) return undefined;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const minutes = num(cfg?.activityWindowMinutes);
  const seconds = num(cfg?.maxAgeSeconds);
  return {
    enabled: true,
    activityWindowMs: minutes !== undefined ? minutes * 60_000 : undefined,
    maxTotal: num(cfg?.maxTotal),
    // The node and the sidecar end an armed connection 600 s after its
    // setup; below 60 s connections would be armed and retired (traffic,
    // deposits) every tick.
    maxAgeMs: seconds !== undefined ? Math.min(Math.max(seconds, 60), 570) * 1000 : undefined,
    maxDepositMsat: num(cfg?.maxDepositMsat),
  };
}
