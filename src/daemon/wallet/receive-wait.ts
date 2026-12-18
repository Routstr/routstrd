import { recoveryKey, trackRecovery, waitForRecoveryWork, type RecoveryWork } from "./recovery-work";

/** A foreground deadline must not release a monetary operation's ownership.
 * Reuse the same work for duplicate receives, and include it in shutdown drain.
 */
export async function waitForReceive<T>(
  outstanding: RecoveryWork,
  tokenHash: string,
  receive: () => Promise<T>,
  timeoutMs = 15_000,
): Promise<T> {
  const key = recoveryKey("foreground-receive", tokenHash);
  let work = outstanding.get(key) as Promise<T> | undefined;
  if (!work) {
    work = Promise.resolve().then(receive);
    trackRecovery(outstanding, key, work);
  }
  return waitForRecoveryWork(work, timeoutMs);
}

/** Wait inside the shared work: startup delays neither extend a caller's
 * deadline nor allow a timed-out caller to leave a second receive behind. */
export function waitForReceiveAfterRecovery<T>(
  outstanding: RecoveryWork,
  tokenHash: string,
  recovery: Promise<void>,
  receive: () => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  return waitForReceive(outstanding, tokenHash, async () => {
    await recovery;
    return receive();
  }, timeoutMs);
}
