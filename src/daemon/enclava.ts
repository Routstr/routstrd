import type { EnclavaPinIdentityCheck } from "@routstr/sdk/bun";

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

/** Per-origin reasons the switch reports; the three causes stay distinct. */
type EnclavaIdentityFinding = Omit<Extract<EnclavaPinIdentityCheck, { ok: false }>, "ok">;

/** Run the store-only check for every pin, even if an earlier check failed. */
export function checkEnclavaIdentities<Pin>(
  pins: readonly Pin[],
  verify: (pin: Pin) => EnclavaPinIdentityCheck,
): EnclavaIdentityFinding[] {
  return pins.flatMap((pin) => {
    const identity = verify(pin);
    return identity.ok ? [] : [{ origin: identity.origin, code: identity.code, reason: identity.reason }];
  });
}

/**
 * `tee: { mode, eligible }` for /status and /providers.
 *
 * There is no separate "pinned" set to report: an origin is eligible when the
 * mode admits it, and under `required` each of those still has to pass its own
 * appraisal before a request is written. Naming a subset here would restate a
 * configuration the daemon no longer has.
 */
export interface TeeSurface {
  mode: TeeMode;
  eligible: string[];
}

export function teeSurface(mode: TeeMode, allOrigins: readonly string[]): TeeSurface {
  // Every mode admits every discovered origin here; the difference is what
  // happens at request time, which is an appraisal, not an origin filter.
  return { mode, eligible: [...new Set(allOrigins)] };
}

/**
 * The only trust a running daemon can load: an optional verifier override.
 * Pins are gone, so there is no per-origin trust set to compare against
 * config.json, and no restart requirement for an origin list.
 */
export interface EnclavaLoadedTrust {
  verifier?: { jsPath: string; jsSha256: string; wasmPath: string; wasmSha256: string };
}

/**
 * Stable text for one trust set: lowercase verifier hashes only. Paths are
 * compared verbatim -- resolving them here would make the answer depend on the
 * daemon's working directory.
 */
export function normalizeEnclavaTrust(spec: EnclavaLoadedTrust | undefined): string {
  const verifier = spec?.verifier && {
    jsPath: spec.verifier.jsPath,
    jsSha256: spec.verifier.jsSha256.toLowerCase(),
    wasmPath: spec.verifier.wasmPath,
    wasmSha256: spec.verifier.wasmSha256.toLowerCase(),
  };
  return JSON.stringify({ verifier: verifier ?? null });
}

export function sameEnclavaTrust(a: EnclavaLoadedTrust | undefined, b: EnclavaLoadedTrust | undefined): boolean {
  return normalizeEnclavaTrust(a) === normalizeEnclavaTrust(b);
}

export type TeeMode = "off" | "auto" | "required" | "exclude";
export const TEE_MODES: readonly TeeMode[] = ["off", "auto", "required", "exclude"];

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

const SAME_ORIGIN = (a: string, b: string): boolean => {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return a === b;
  }
};

/**
 * One mode transition, atomic from the outside: on any refusal or failure the
 * manual-enable list and the client mode are restored, so the stored mode and
 * the client always agree. Pure of I/O beyond the injected effects, so the
 * guarantees below are testable without starting a daemon.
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
  if (mode === "auto" || mode === "exclude") {
    const hasReq = deps.discovered.length === 0;
    if (hasReq) warning = mode === "auto"
      ? "no origins discovered yet; attestation is inactive"
      : "no origins discovered yet; nothing to exclude";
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
