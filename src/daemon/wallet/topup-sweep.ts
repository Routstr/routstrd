import type { RoutstrClient } from "@routstr/sdk/bun";
import { logger } from "../../utils/logger";

type RecoveryManager = Pick<ReturnType<RoutstrClient["getBalanceManager"]>,
  "getTopUpRecoveryState" | "recoverPendingTopUp">;

/** Recover only funding-blocking rows. The SDK owns settlement and durable cleanup. */
export function createTopUpSweep(
  storage: { getXcashuTokens(): Record<string, { token: string }[]> },
  manager: RecoveryManager,
) {
  let active: Promise<void> | undefined;
  async function run() {
    let cleared = 0;
    let unresolved = 0;
    for (const [provider, entries] of Object.entries(storage.getXcashuTokens())) {
      for (const { token } of entries) {
        try {
          const state = manager.getTopUpRecoveryState(provider, token);
          if (state !== "pending" && state !== "settled_cleanup_pending") continue;
          if ((await manager.recoverPendingTopUp(provider, token)).success) cleared++;
          else unresolved++;
        } catch {
          // Isolate failures; raw adapter errors may contain bearer tokens.
          unresolved++;
        }
      }
    }
    if (cleared || unresolved) logger.log(`Provider top-up sweep: ${cleared} cleared, ${unresolved} not cleared.`);
  }
  return () => active ??= run()
    .catch(() => logger.warn("Could not complete provider top-up ledger sweep."))
    .finally(() => { active = undefined; });
}
