// Must stay the first import: @peculiar/x509 (the SDK's confidential TLS client)
// needs it before tsyringe loads, and the bundler runs that package's own import
// of it too late in dist/.
import "reflect-metadata";
import { createServer } from "http";
import { existsSync, unlinkSync } from "fs";
import {
  ProviderManager,
  MintDiscovery,
  createStorageAdapterFromStore,
  createSdkStore,
  formatModelPathWarmSummary,
} from "@routstr/sdk/bun";
// Every SDK value the daemon constructs or matches comes from the bun
// entrypoint. The SDK is built with tsup `splitting: false`, so each
// entrypoint carries its own copy of every class; importing RoutstrClient from
// the root while taking ModelManager or the Enclava transport from /bun would
// put two copies of each class in one process, and the client would be checked
// against a different copy than the transport it is handed. ModelManager
// here is BunModelManager, which gives persistent Nostr event storage
// (eventStoreDbPath) its SQLite-backed factory.
import {
  ModelManager,
  closeConfidentialConnections,
  drainConfidentialConnections,
  createBunSqliteRequestLifecycleDriver,
  createEnclavaTransport,
} from "@routstr/sdk/bun";
import { initializeDaemonLifecycle } from "./request-lifecycle";
import { primeEnclavaOrLog as runPrimingOrLog, primeEnclavaProviders as reportPriming } from "./enclava";
import type { SdkLogger } from "@routstr/sdk/bun";
import {
  CONFIG_DIR,
  DB_PATH,
  SOCKET_PATH,
  PID_FILE,
  REQUEST_RESPONSE_LOGS_DIR,
  type RoutstrdConfig,
} from "../utils/config";
import { logger } from "../utils/logger";
import { createUpdateCheckJob } from "./update-check-job";
import { createRecurringJob } from "./recurring-job";


function makeSdkLogger(prefix?: string): SdkLogger {
  const tag = prefix ? `[${prefix}]` : undefined;
  const fmt = (...args: unknown[]) => (tag ? [tag, ...args] : args);
  return {
    log: (...args: unknown[]) => logger.log(...fmt(...args)),
    warn: (...args: unknown[]) => logger.warn(...fmt(...args)),
    error: (...args: unknown[]) => logger.error(...fmt(...args)),
    debug: (...args: unknown[]) => logger.debug(...fmt(...args)),
    child: (p: string) => makeSdkLogger(prefix ? `${prefix}:${p}` : p),
  };
}
const daemonSdkLogger: SdkLogger = makeSdkLogger();
const STARTUP_LOG_PREFIX = "[routstrd:start]";

function startupProgress(message: string): void {
  logger.info(message);
  console.log(`${STARTUP_LOG_PREFIX} ${message}`);
}

import { parseArgs } from "./args";
import { ConfigUnreadableError, ensureDirs, loadDaemonConfig, loadDaemonConfigSync, saveDaemonConfig } from "./config-store";
import {
  createBunSqliteDriver,
  createBunSqliteUsageTrackingDriver,
  createShardedDiscoveryAdapter,
} from "@routstr/sdk/storage/bun";
import { createWalletAdapter } from "./wallet";
import type { AutoRefillConfig } from "./wallet/auto-refill";
import { recoverParkedTokens } from "./wallet/parked-tokens";
import { createTopUpSweep } from "./wallet/topup-sweep";
import { createModelService } from "./models";
import { resolveDaemonIdentity } from "./identity";
import { createDaemonRequestHandler } from "./http";
import { createShutdown } from "./shutdown";
import { FileRequestResponseLogSink } from "./request-response-log-sink";
import { formatModelRefreshSummary, refreshModelsAndIntegrations } from "../integrations";
import { RoutstrClient } from "@routstr/sdk/bun";
import { mkdirSync } from "fs";
import { dirname } from "path";
import {
  assertLegacyCocodNotRunning,
  claimLegacyCocodPidFile,
  createCocoClient,
  stopLegacyCocod,
} from "./wallet/coco-client";
import { migrateLegacyWallet } from "./wallet/migration";
import {
  legacyCocodPidPath,
  legacyCocodSocketPath,
} from "./wallet/paths";
import { installGlobalErrorHandlers } from "./fatal-error";

// Global error handlers — the daemon is spawned detached with stdout/stderr
// redirected to a file, so without these, uncaught async errors would kill
// the process silently. Uncaught exceptions are fatal: the process state can
// no longer be trusted, so the daemon logs and exits for its supervisor to
// restart (see fatal-error.ts).
export async function runDaemon(argv: string[] = process.argv): Promise<void> {
  installGlobalErrorHandlers();
  // Install signal handlers before migration and wallet startup. If a signal
  // arrives before the full shutdown path is wired, process.exit() still runs
  // the synchronous PID-lock exit hooks registered by claimPidFile.
  let shutdownDaemon: () => void = () => process.exit(0);
  let isStopping: () => boolean = () => false;
  const shutdownForSignal = (signal: NodeJS.Signals) => {
    logger.log(`Received ${signal}; shutting down...`);
    shutdownDaemon();
  };
  process.once("SIGINT", shutdownForSignal);
  process.once("SIGTERM", shutdownForSignal);

  startupProgress("Loading configuration...");
  const args = parseArgs(argv);
  const config = await loadDaemonConfig();

  const port = args.port ?? config.port ?? 8008;
  const host = args.host || config.host || "127.0.0.1";
  const provider = args.provider || config.provider;
  const requestResponseLogDir =
    process.env.ROUTSTRD_REQUEST_RESPONSE_LOG_DIR ||
    (config.requestResponseLogging?.enabled
      ? config.requestResponseLogging.dir || REQUEST_RESPONSE_LOGS_DIR
      : undefined);
  const requestResponseLogSink = requestResponseLogDir
    ? new FileRequestResponseLogSink({
        dir: requestResponseLogDir,
        logger: daemonSdkLogger.child("request-response-log"),
      })
    : undefined;

  // Nothing is loaded from the host: there is no verifier override and no pin
  // list any more. A node's identity is the listing it signs, the SDK carries
  // the release signer and its own bundled verifier, and the signed release
  // names its own image. The mode alone decides which admission policy later
  // requests are graded under.
  startupProgress(
    config.enclava && config.enclava.mode !== "off"
      ? `Enclava: mode ${config.enclava.mode}; every attested origin is appraised per request, ` +
        "against a team-signed image release and the SDK's own safety baseline."
      : "Enclava: mode off.",
  );

  await ensureDirs();

  const updatedConfig = { ...config, port, host, provider };
  saveDaemonConfig(updatedConfig);

  startupProgress("Opening Routstr databases...");
  const sqliteDriver = await createBunSqliteDriver(DB_PATH, { logger: daemonSdkLogger });
  const { store, hydrate } = createSdkStore({ driver: sqliteDriver });
  await hydrate;
  const usageTrackingDriver = await createBunSqliteUsageTrackingDriver({
    dbPath: DB_PATH,
    legacyStorageDriver: sqliteDriver,
  });

  const requestLifecycleDriver = await createBunSqliteRequestLifecycleDriver({ dbPath: DB_PATH });

  const discoveryAdapter = await createShardedDiscoveryAdapter({ driver: sqliteDriver });
  const storageAdapter = createStorageAdapterFromStore(store);
  startupProgress("Routstr databases ready.");
  // The node's own identity, when it has one. Discovery policy authored by it
  // outranks the advertiser's (SDK identity precedence), which is what makes a
  // local model-path whitelist possible without a second config mechanism.
  const identity = resolveDaemonIdentity(config);
  const modelManager = new ModelManager(discoveryAdapter, {
    logger: daemonSdkLogger,
    eventStoreDbPath: `${CONFIG_DIR}/events.db`,
    routstrPubkey: config.routstrPubkey,
    routstrModelsPubkey: config.routstrModelsPubkey,
    routstrImageModelsPubkey: config.routstrImageModelsPubkey,
    nostrRelays: config.relays,
    identityPubkey: identity?.pubkey,
    identitySigner: identity?.sign,
  });
  // Create shared ProviderManager for consistent failure tracking across all requests
  const providerManager = new ProviderManager(discoveryAdapter, store, daemonSdkLogger);
  // Mint discovery owns the mint cache the wallet uses to refuse a mint a
  // provider does not accept. Its own 21-minute TTL gates network refreshes.
  const mintDiscovery = new MintDiscovery(discoveryAdapter, {
    logger: daemonSdkLogger,
  });
  // Always present, so switching to `required` needs no restart. Coverage is
  // every origin that publishes an enclave claim, and the SDK's verifier is
  // loaded lazily on its first appraisal, so an `off` daemon pays nothing for
  // carrying this. No pins and no appraiser are passed: a pin would only carry
  // transport budgets now, and the bundled verifier is the only one we use.
  const enclavaTransport = createEnclavaTransport({
    modelManager,
    discoveryAdapter,
  });
  let refundClient: RoutstrClient | undefined;
  const primeEnclavaProviders = enclavaTransport
    ? (force = false) => {
        // The client is constructed after the wallet, later in startup; every
        // caller runs after startup, so an unassigned client here would be a
        // wiring bug, not a normal state, and is reported rather than hidden.
        if (!refundClient) throw new Error("Enclava priming requested before the client exists");
        return reportPriming(() => refundClient!.primeEnclavaProviders(force), daemonSdkLogger);
      }
    : undefined;
  const primeEnclavaOrLog = (phase: string) =>
    runPrimingOrLog(primeEnclavaProviders, logger, phase);

  const {
    ensureProvidersBootstrapped,
    getRoutstr21Models,
    getAvailableModels,
    getImageModelCuration,
    getModelProviders,
    getModelPaths,
    getModelPathPolicySource,
    setLocalModelPaths,
    refreshProvidersAndModels,
  } = createModelService(modelManager, providerManager, store, mintDiscovery);

  // The daemon may be launched directly (or by an older/global CLI), so do
  // not rely on the parent command having stopped the external wallet first.
  await stopLegacyCocod({
    socketPath: legacyCocodSocketPath(),
    pidFilePath: legacyCocodPidPath(),
  });

  const migration = await migrateLegacyWallet({
    assertLegacyStopped: () =>
      assertLegacyCocodNotRunning({
        socketPath: legacyCocodSocketPath(),
      }),
    acquireLegacyLock: () => {
      mkdirSync(dirname(legacyCocodPidPath()), {
        recursive: true,
        mode: 0o700,
      });
      return claimLegacyCocodPidFile({
        pidFilePath: legacyCocodPidPath(),
      });
    },
  });
  if (migration.status === "migrated") {
    startupProgress(`Wallet migrated from ${migration.from} to ${migration.to}.`);
    for (const warning of migration.cleanupWarnings) logger.warn(warning);
  }

  const walletClient = await createCocoClient();

  // ── Auto-refill configuration ────────────────────────────────
  // Uses a getter that reads config from disk each cycle, so
  // CLI changes take effect immediately without a daemon restart.

  // Background jobs read config on every tick. A file the operator broke at
  // runtime must not kill the daemon: log it once and skip the tick, until a
  // successful read or save clears the cached failure.
  let loggedConfigError: ConfigUnreadableError | undefined;
  const readConfigForBackgroundJob = (job: string): RoutstrdConfig | undefined => {
    try {
      return loadDaemonConfigSync();
    } catch (error) {
      if (!(error instanceof ConfigUnreadableError)) throw error;
      if (loggedConfigError !== error) {
        loggedConfigError = error;
        logger.error(`Skipping ${job}: ${error.message}`);
      }
      return undefined;
    }
  };

  const getAutoRefillConfig = (): AutoRefillConfig | undefined => {
    const cfg = readConfigForBackgroundJob("auto-refill");
    // Unreadable config: no auto-refill this cycle. Never spend against a
    // config the daemon cannot parse.
    if (cfg === undefined) return undefined;
    if (cfg.nwc?.autoRefill?.enabled && cfg.nwc?.connectionString) {
      return {
        threshold: cfg.nwc.autoRefill.threshold,
        amount: cfg.nwc.autoRefill.amount,
        cooldownMs: cfg.nwc.autoRefill.cooldownMs,
      };
    }
    return undefined;
  };

  const walletAdapter = await createWalletAdapter({
    walletClient,
    getAutoRefillConfig,
    nwcConnectionString: config.nwc?.connectionString,
  });

  // One client for routing, wallet and refunds (F2). Everything the daemon
  // owns is passed here, not on the routeRequests call: when a client is
  // supplied the SDK ignores those per-call options, so a second copy of them
  // would be a silent source of truth nobody reads.
  refundClient = new RoutstrClient(
    walletAdapter,
    storageAdapter,
    discoveryAdapter,
    "min",
    "apikeys",
    {
      logger: daemonSdkLogger,
      usageTrackingDriver,
      sdkStore: store,
      providerManager,
      ...(requestResponseLogSink ? { requestResponseLogSink } : {}),
      enclava: { mode: config.enclava?.mode ?? "off", transport: enclavaTransport },
    },
  );
  if (!refundClient) throw new Error("unreachable: client just constructed");

  // Wallet startup has acquired the process PID lock. Only its owner may
  // interrupt the previous daemon instance's unfinished rows.
  const lifecycleOwnerInstanceId = await initializeDaemonLifecycle(requestLifecycleDriver, DB_PATH);
  const server = createServer();
  server.on(
    "request",
    createDaemonRequestHandler({
      provider,
      server,
      shutdown: () => shutdownDaemon(),
      isStopping: () => isStopping(),
      store,
      walletClient,
      walletAdapter,
      storageAdapter,
      discoveryAdapter,
      modelManager,
      ensureProvidersBootstrapped,
      getRoutstr21Models,
      getAvailableModels,
      getImageModelCuration,
      getModelProviders,
      getModelPaths,
      getModelPathPolicySource,
      setLocalModelPaths,
      refreshProvidersAndModels,
      mode: config.mode || "apikeys",
      autoModelPath: config.autoModelPath === true,
      confidentialUpstream: config.confidentialUpstream,
      maxTokens: config.maxTokens ?? 64000,
      maxRequestBytes: config.maxRequestBytes,
      routstrPubkey: config.routstrPubkey,
      routstrModelsPubkey: config.routstrModelsPubkey,
      usageTrackingDriver,
      requestLifecycleDriver,
      lifecycleOwnerInstanceId,
      providerManager,
      refundClient,
      requestResponseLogSink,
      ...(primeEnclavaProviders ? { primeEnclavaProviders } : {}),
      ...(enclavaTransport
        ? {
            hasEnclavaTransport: true,
            enclavaOrigins: () => discoveryAdapter.getBaseUrlsList(),
          }
        : {}),
    }),
  );

  Bun.write(PID_FILE, String(process.pid));

  try {
    if (existsSync(SOCKET_PATH)) {
      unlinkSync(SOCKET_PATH);
    }
  } catch {
    // Ignore
  }

  const DEFAULT_REFRESH_INTERVAL_MS = 21 * 60 * 1000; // 21 mins
  // While the job is disabled we keep a light poll running so `clients
  // --enable-automatic-refresh` takes effect without a daemon restart.
  const DISABLED_REFRESH_POLL_MS = 60 * 1000;

  /**
   * Read autoRefresh from disk on every tick (like the NWC auto-refill
   * getter) so CLI/config changes apply immediately without a restart.
   */
  const readAutoRefreshSettings = (): {
    enabled: boolean;
    intervalMs: number;
  } => {
    const autoRefresh = readConfigForBackgroundJob("provider refresh")?.autoRefresh;
    const intervalMs =
      typeof autoRefresh?.intervalMs === "number" && autoRefresh.intervalMs > 0
        ? autoRefresh.intervalMs
        : DEFAULT_REFRESH_INTERVAL_MS;
    return { enabled: autoRefresh?.enabled !== false, intervalMs };
  };

  // Recurring job to refresh routstr21 models. The job reads its own cadence
  // from config on every pass, so enabling/disabling takes effect without a
  // restart; `createRecurringJob` owns the timer and the start/stop lifecycle.
  let disabledNoticeLogged = false;

  /**
   * Refresh the auto-pinned model-path lookups off the request path.
   *
   * Model-path ranking runs on every request, but its per-model node lookups
   * are cached (10 min fresh, 1 h stale) and refreshed lazily. A cold or
   * expired entry makes the next request wait for the ranking budget (6s)
   * whenever any node is slow, so warm them with the model refresh instead:
   * the cache then stays inside its stale window and no request pays the
   * probe. Skipped while autoModelPath is disabled — nothing would read it.
   */
  const runModelPathWarm = async (label: string): Promise<void> => {
    if (readConfigForBackgroundJob("model-path warm")?.autoModelPath !== true) return;
    logger.debug(`[${label}] Warming model-path caches...`);
    const warmStartedAt = Date.now();
    try {
      const results = await providerManager.warmModelPathCaches();
      logger.log(
        `[${label}] ${formatModelPathWarmSummary(results)} (${Date.now() - warmStartedAt}ms)`
      );
    } catch (error) {
      logger.error(`[${label}] Model-path warm failed:`, error);
    }
  };

  const runScheduledRefresh = async (): Promise<void> => {
    // One line per pass at `info` (below); the phase markers stay at `debug`
    // because this repeats every 21 minutes and the pass is not news.
    const startedAt = Date.now();
    logger.debug("Running scheduled Nostr event refresh...");
    try {
      await modelManager.refreshNostrEvents();
    } catch (error) {
      logger.error("Scheduled Nostr event refresh failed:", error);
    }

    logger.debug("Running scheduled model refresh...");
    try {
      const result = await refreshModelsAndIntegrations(
        getRoutstr21Models,
        updatedConfig,
        "Scheduled",
      );
      logger.log(
        formatModelRefreshSummary("Scheduled", result, Date.now() - startedAt),
      );
    } catch (error) {
      logger.error("Scheduled model refresh failed:", error);
    }
    await runModelPathWarm("Scheduled");
    // Identity evidence is discovery state: reload it for the origins this
    // client has contacted, so request-time checks never consult a stale
    // listing or one that has since been superseded.
    await primeEnclavaOrLog("scheduled refresh");
  };

  /**
   * Wait until the next pass, or `null` when the job must not arm a timer.
   *
   * A disabled job still polls slowly so `clients --enable-automatic-refresh`
   * takes effect without a daemon restart; that is the only reason this returns
   * a delay at all while disabled.
   */
  const nextRefreshDelayMs = (): number | null => {
    const { enabled, intervalMs } = readAutoRefreshSettings();
    if (!enabled) {
      if (!disabledNoticeLogged) {
        logger.log(
          "Scheduled refresh job is disabled (autoRefresh.enabled=false). Polling for re-enable every 60s.",
        );
        disabledNoticeLogged = true;
      }
      return Math.min(intervalMs, DISABLED_REFRESH_POLL_MS);
    }
    if (disabledNoticeLogged) {
      logger.log("Scheduled refresh job re-enabled.");
      disabledNoticeLogged = false;
    }
    return intervalMs;
  };

  const modelRefreshJob = createRecurringJob({
    delayMs: nextRefreshDelayMs,
    run: runScheduledRefresh,
    onError: (error) => logger.error("Model refresh interval escaped:", error),
  });

  const startModelRefreshJob = () => {
    const { enabled, intervalMs } = readAutoRefreshSettings();
    logger.log(
      enabled
        ? `Starting recurring model refresh job (every ${Math.round(intervalMs / 60_000)} minutes)`
        : "Recurring model refresh job is disabled (autoRefresh.enabled=false).",
    );
    modelRefreshJob.start();
  };

  const stopModelRefreshJob = () => {
    if (modelRefreshJob.status() === "idle") return;
    modelRefreshJob.stop();
    logger.log("Stopped recurring model refresh job.");
  };

  // Recurring job to refund pending tokens every 42 minutes.
  //
  // This was a `setInterval`, which starts a new pass on the tick regardless of
  // whether the previous one finished: a slow pool refund could overlap itself
  // and double-refund. The recurring-job primitive runs one pass at a time and
  // measures the next delay from when the pass settled.
  const REFUND_INTERVAL_MS = 42 * 60 * 1000; // 42 minutes

  const sweepTopUps = createTopUpSweep(storageAdapter, refundClient.getBalanceManager());

  const runScheduledRefund = async (): Promise<void> => {
    logger.log("Running scheduled refund...");
    await sweepTopUps();
    // Runs before the "nothing to refund" early return: a parked token can
    // exist with no API key left to refund.
    await recoverParkedTokens(refundClient, storageAdapter, {
      flush: () => store.getState().flush(),
      checkSpent: walletClient.checkParkedProofsSpent?.bind(walletClient),
    });

    const state = store.getState() as any;
    if ((state.apiKeys || []).length === 0) {
      logger.log("No pending tokens to refund.");
      return;
    }

    const mintUrl = walletAdapter.getActiveMintUrl();
    if (!mintUrl) {
      logger.log("No active mint URL for refund.");
      return;
    }

    const spender = refundClient.getCashuSpender();
    const results = await spender.refundProviders(mintUrl);

    const successCount = results.filter(
      (r: { success: boolean }) => r.success,
    ).length;
    logger.log(
      `Scheduled refund completed: ${successCount}/${results.length} providers refunded.`,
    );
  };

  const refundJob = createRecurringJob({
    delayMs: () => REFUND_INTERVAL_MS,
    run: runScheduledRefund,
    onError: (error) => logger.error("Scheduled refund failed:", error),
  });

  const startRefundJob = () => {
    logger.log(
      `Starting recurring refund job (every ${REFUND_INTERVAL_MS / 1000 / 60} minutes)`,
    );
    refundJob.start();
  };

  const stopRefundJob = () => {
    if (refundJob.status() === "idle") return;
    refundJob.stop();
    logger.log("Stopped recurring refund job.");
  };

  // Low-frequency background update check. It only caches the answer in
  // update-state.json for the CLI/TUI to read; it never installs anything.
  const updateCheckJob = createUpdateCheckJob({
    enabled: () => readConfigForBackgroundJob("update check")?.updateCheck !== false,
  });

  let walletDisposePromise: Promise<void> | undefined;
  const disposeWallet = (): Promise<void> => {
    walletDisposePromise ??= walletClient.dispose?.() || Promise.resolve();
    return walletDisposePromise;
  };

  server.on("close", () => {
    stopModelRefreshJob();
    stopRefundJob();
    updateCheckJob.stop();
    void disposeWallet().catch((error) => {
      logger.error("Failed to dispose wallet:", error);
    });
  });

  ({ shutdown: shutdownDaemon, stopping: isStopping } = createShutdown({
    server,
    drainConfidential: drainConfidentialConnections,
    closeConfidential: closeConfidentialConnections,
    disposeWallet,
    exit: () => process.exit(0),
    log: (message) => logger.log(message),
  }));

  // Without this a listen failure only reaches uncaughtException, which logs and
  // returns, leaving the daemon alive holding the wallet locks with no listener.
  server.on("error", (error) => {
    logger.error("Failed to start Routstr daemon:", error);
    console.error(
      "Failed to start Routstr daemon:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });

  startupProgress("Starting HTTP server...");
  server.listen(port, host, async () => {
    // Recover durable top-ups without waiting for discovery or delaying HTTP startup.
    void sweepTopUps();
    logger.log(`Routstr daemon listening on http://${host}:${port}/v1`);
    if (requestResponseLogDir) {
      logger.log(`Raw request/response logs: ${requestResponseLogDir}`);
    }

    // Start the recurring model refresh job after initial bootstrap
    void ensureProvidersBootstrapped()
      .then(async () => {
        const initialRefreshStartedAt = Date.now();
        // Bootstrap already refreshed expired provider/review/mapping/model
        // evidence. Reuse it here; scheduled and explicit refreshes still force
        // network discovery. Do not immediately query every relay twice.
        startModelRefreshJob();
        startRefundJob();
        updateCheckJob.start();
        // Run an immediate refresh to populate models right away. Client
        // integrations are skipped when the scheduled job is disabled, so a
        // restart does not overwrite hand-edited client configs.
        const result = await refreshModelsAndIntegrations(
          // Check provider TTLs even with a persisted warm cache; ordinary
          // model-list readers still serve stale models without this wait.
          (force) => getRoutstr21Models(force, true),
          updatedConfig,
          "Initial",
          {
            forceRefresh: false,
            refreshIntegrations: readAutoRefreshSettings().enabled,
          },
        );
        logger.log(
          formatModelRefreshSummary(
            "Initial",
            result,
            Date.now() - initialRefreshStartedAt,
          ),
        );
        await runModelPathWarm("Initial");
      })
      .catch((error) => {
        logger.error("Initial model refresh failed:", error);
        // Still start the jobs even if initial refresh fails
        startModelRefreshJob();
        startRefundJob();
        updateCheckJob.start();
      });
    // No priming here. The transport covers origins lazily, so at this point it
    // tracks none and a startup prime would iterate an empty map. The SDK
    // loads missing evidence on the first covered request; the scheduled pass
    // refreshes what has been contacted since.
  });
}

if (import.meta.main) {
  runDaemon().catch((error) => {
    logger.error("Failed to start Routstr daemon:", error);
    // Also write to stderr so the spawning CLI can surface the real error
    // (stdout/stderr are redirected to debug.log by start-daemon.ts).
    console.error(
      "Failed to start Routstr daemon:",
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  });
}
