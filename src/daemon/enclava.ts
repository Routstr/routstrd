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

/**
 * Report per-origin priming rejections; rethrow only if priming itself failed.
 * `force` is forwarded to the transport: an explicit operator refresh must
 * re-read cached evidence, while startup and scheduled passes reuse it.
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

/**
 * `tee: { mode, eligible }` for /status and /providers.
 *
 * There is no pinned set to report: an origin is eligible when the mode admits
 * it, and under `required` each of those still has to pass its own appraisal
 * before a request is written. Naming a subset here would restate a
 * configuration the daemon no longer has.
 */
export interface TeeSurface {
  mode: TeeMode;
  /** Origins discovery knows about, i.e. the candidates this mode admits. */
  eligible: string[];
}

/**
 * Report the origins a mode admits. `off` admits none for attestation: no
 * origin is graded as a TEE node until the operator asks for one.
 */
export function teeSurface(mode: TeeMode, allOrigins: readonly string[]): TeeSurface {
  const unique = [...new Set(allOrigins)];
  return { mode, eligible: mode === "off" ? [] : unique };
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
