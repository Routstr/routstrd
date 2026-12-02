/**
 * Daemon-side Enclava helpers that are not request handling.
 *
 * Priming loads each pinned origin's signed identity into discovery state.
 * It is the precondition `required` needs before the first request; without
 * it a freshly started daemon refuses every request to a pinned origin until
 * an operator triggers a refresh by hand. It is discovery work, so a failure
 * is logged and the daemon keeps serving; it must never be fatal.
 */

/** A logger with the two methods priming reports through. */
export interface PrimingLogger {
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/** Report per-origin priming rejections; rethrow only if priming itself failed. */
export async function primeEnclavaProviders(
  prime: () => Promise<Map<string, PromiseSettledResult<void>>>,
  logger: PrimingLogger,
): Promise<void> {
  const results = await prime();
  for (const [origin, result] of results) {
    if (result.status === "rejected") {
      logger.warn(`Enclava identity for ${origin} not available: ${String(result.reason)}`);
    }
  }
}

/**
 * Run priming as part of a discovery phase (startup, scheduled refresh,
 * providers enable). A failure to prime is logged with the phase name and
 * swallowed: the daemon keeps listening and keeps routing under whatever
 * mode allows, rather than failing startup or a 21-minute pass.
 */
export async function primeEnclavaOrLog(
  prime: (() => Promise<void>) | undefined,
  logger: PrimingLogger,
  phase: string,
): Promise<void> {
  if (!prime) return;
  try {
    await prime();
  } catch (error) {
    logger.error(`Enclava priming failed during ${phase}:`, error);
  }
}
