/**
 * Daemon-side Enclava helpers that are not request handling.
 *
 * The SDK loads missing identity evidence on demand before dispatch. Daemon
 * refreshes revisit origins already tracked by the transport.
 */

/** A logger with the two methods priming reports through. */
export interface PrimingLogger {
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

/**
 * Report per-origin priming rejections; rethrow only if priming itself failed.
 * `force` is forwarded to the transport: an explicit operator refresh must
 * re-read cached evidence, while scheduled passes may reuse it.
 */
export async function primeEnclavaProviders(
  prime: (force?: boolean) => Promise<Map<string, PromiseSettledResult<void>>>,
  logger: PrimingLogger,
  force = false,
): Promise<void> {
  const results = await prime(force);
  for (const [origin, result] of results) {
    if (result.status === "rejected") {
      logger.warn(`Enclava identity for ${origin} not available: ${String(result.reason)}`);
    }
  }
}

/**
 * A failed background prime is logged without interrupting routing.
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

export type TeeMode = "off" | "auto" | "required";
export const TEE_MODES: readonly TeeMode[] = ["off", "auto", "required"];

export interface TeeSwitchOutcome {
  status: number;
  payload: Record<string, unknown>;
  warning?: string;
}

export interface TeeSwitchDeps {
  mode: TeeMode;
  force: boolean;
  hasTransport: boolean;
  /** Origins discovery currently lists; used only to warn about an empty surface. */
  discovered: readonly string[];
  currentMode: () => TeeMode;
  setMode: (mode: TeeMode) => void;
  /** Persist the mode; throws if the write fails. */
  persist: (mode: TeeMode) => void;
}

/**
 * One mode transition, atomic from the outside: on any refusal or failed write
 * the client mode is restored, so the stored mode and the client agree. Pure of
 * I/O beyond the injected effects, so the guarantees below are testable without
 * starting a daemon.
 *
 * Nothing here touches discovery, manual enables or the network: switching the
 * mode only decides which admission policy later requests are graded under.
 */
export function switchTeeMode(deps: TeeSwitchDeps): TeeSwitchOutcome {
  const { mode } = deps;

  // `required` needs a transport, not a pin list: the origins are whatever
  // discovery knows, and each request proves itself before it can be paid for.
  if (mode === "required" && !deps.hasTransport) {
    return {
      status: 409,
      payload: {
        error: "required mode needs the Enclava transport (restart with an enclava section)",
        error_type: "tee_requires_trust",
        mode,
      },
    };
  }

  let warning: string | undefined;
  if (mode === "required" && deps.discovered.length === 0) {
    warning = "no origins discovered yet; requests will be refused until an attested provider appears";
  }
  if (mode === "auto" && deps.discovered.length === 0) {
    warning = "no origins discovered yet; attestation is inactive";
  }

  const previousMode = deps.currentMode();
  try {
    deps.setMode(mode);
    deps.persist(mode);
  } catch (error) {
    deps.setMode(previousMode);
    return {
      status: 500,
      payload: {
        error: `could not persist the Enclava mode: ${error instanceof Error ? error.message : String(error)}`,
        error_type: "tee_persist_failed",
        mode: previousMode,
      },
    };
  }

  return {
    status: 200,
    payload: {
      output: {
        mode,
        force: deps.force,
        ...(warning ? { warning } : {}),
        applies_to: "future requests; in-flight work keeps the mode it started with",
      },
    },
    ...(warning ? { warning } : {}),
  };
}
