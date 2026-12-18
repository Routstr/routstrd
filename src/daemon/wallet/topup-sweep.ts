import type { RoutstrClient } from "@routstr/sdk/bun";
import { logger } from "../../utils/logger";

type RecoveryManager = Pick<ReturnType<RoutstrClient["getBalanceManager"]>,
  "getTopUpRecoveryState" | "recoverPendingTopUp">;

/** The two levels this sweep reports at; injected so tests can assert them. */
export interface TopUpSweepLog {
  log(message: string): void;
  warn(message: string): void;
}

/** Recover only funding-blocking rows. The SDK owns settlement and durable cleanup. */
export function createTopUpSweep(
  storage: { getXcashuTokens(): Record<string, { token: string }[]> },
  manager: RecoveryManager,
  log: TopUpSweepLog = logger,
) {
  let active: Promise<void> | undefined;
  async function run() {
    let cleared = 0;
    /** Rows per provider that still block funding. Base URLs are not secret. */
    const unresolved = new Map<string, number>();
    const noteUnresolved = (provider: string) => {
      unresolved.set(provider, (unresolved.get(provider) ?? 0) + 1);
    };
    for (const [provider, entries] of Object.entries(storage.getXcashuTokens())) {
      for (const { token } of entries) {
        try {
          const state = manager.getTopUpRecoveryState(provider, token);
          if (state !== "pending" && state !== "settled_cleanup_pending") continue;
          if ((await manager.recoverPendingTopUp(provider, token)).success) cleared++;
          else noteUnresolved(provider);
        } catch {
          // Isolate failures; raw adapter errors may contain bearer tokens.
          noteUnresolved(provider);
        }
      }
    }
    if (unresolved.size === 0) {
      if (cleared) log.log(`Provider top-up sweep: ${cleared} cleared.`);
      return;
    }
    const stuck = [...unresolved]
      .map(([provider, count]) => (count > 1 ? `${provider} x${count}` : provider))
      .join(", ");
    const notCleared = [...unresolved.values()].reduce((total, count) => total + count, 0);
    // Naming the provider is the actionable part: an unresolved row blocks
    // funding for that provider only. Tokens and adapter messages stay out.
    log.warn(
      `Provider top-up sweep: ${cleared} cleared, ${notCleared} not cleared; stuck: ${stuck}.`,
    );
  }
  return () => active ??= run()
    .catch(() => logger.warn("Could not complete provider top-up ledger sweep."))
    .finally(() => { active = undefined; });
}
