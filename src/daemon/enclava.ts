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

/** Per-origin reasons the switch reports; the three causes stay distinct. */
export type EnclavaIdentityCode = "IDENTITY_UNAVAILABLE" | "IDENTITY_MISMATCH" | "POLICY_MISMATCH";

export interface EnclavaIdentityFinding {
  origin: string;
  code: EnclavaIdentityCode;
  reason: string;
}

/** The pin fields the switch needs: identity coordinate and canonical origin. */
export type EnclavaPinIdentity = { origin: string; coordinate: string };

const PREWRITE_CODE: Record<string, EnclavaIdentityCode> = {
  ENCLAVA_IDENTITY_UNAVAILABLE: "IDENTITY_UNAVAILABLE",
  ENCLAVA_IDENTITY_MISMATCH: "IDENTITY_MISMATCH",
  ENCLAVA_POLICY_MISMATCH: "POLICY_MISMATCH",
  // A channel check cannot pass without a socket, so it can only mean the
  // local evidence is not usable here.
  ENCLAVA_CHANNEL_UNVERIFIED: "IDENTITY_UNAVAILABLE",
};

export function classifyEnclavaIdentityError(error: unknown): EnclavaIdentityFinding["code"] {
  const code = (error as { code?: unknown } | null)?.code;
  return (typeof code === "string" && PREWRITE_CODE[code]) || "IDENTITY_UNAVAILABLE";
}

/**
 * The switch's local identity check (design §7.4 step 3). Synchronous and
 * socket-free: every fact comes from discovery state already in memory.
 *
 * `readIdentity` is the model manager's local read (announcement + release
 * presence, listing signature, review label). Only when every pin reads
 * locally do we ask the transport to re-verify the release and compare its
 * digest with the pinned policy — that path is store-only at this point,
 * because the evidence it looks up is exactly what just read successfully.
 * Anything else would let a settings change depend on network liveness.
 */
export async function checkEnclavaIdentities(deps: {
  pins: readonly EnclavaPinIdentity[];
  readIdentity: (pin: EnclavaPinIdentity) => unknown;
  verify: () => Promise<Map<string, PromiseSettledResult<void>>>;
}): Promise<EnclavaIdentityFinding[]> {
  const findings: EnclavaIdentityFinding[] = [];
  for (const pin of deps.pins) {
    try {
      deps.readIdentity(pin);
    } catch (error) {
      findings.push({
        origin: pin.origin,
        code: "IDENTITY_UNAVAILABLE",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (findings.length > 0) return findings;
  const results = await deps.verify();
  for (const [origin, result] of results) {
    if (result.status === "rejected") {
      findings.push({
        origin,
        code: classifyEnclavaIdentityError(result.reason),
        reason: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }
  return findings;
}

/** `tee: { mode, pinned, eligible }` for /status and /providers. */
export interface TeeSurface {
  mode: string;
  pinned: string[];
  eligible: string[];
}

export function teeSurface(
  mode: string,
  pinnedOrigins: readonly string[],
  allOrigins: readonly string[],
): TeeSurface {
  const pinned = [...pinnedOrigins];
  const isPinned = (origin: string) => pinned.includes(origin);
  const eligibleFor = (origin: string): boolean => {
    if (mode === "required") return isPinned(origin);
    if (mode === "exclude") return !isPinned(origin);
    return true;
  };
  const pool = allOrigins.length > 0 ? allOrigins.filter(eligibleFor) : pinned.filter(eligibleFor);
  return { mode, pinned, eligible: [...new Set(pool)] };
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
  pins: readonly EnclavaPinIdentity[];
  hasTransport: boolean;
  /** Origins the operator explicitly disabled; never overridden. */
  manuallyDisabled: readonly string[];
  manuallyEnabled: readonly string[];
  /** Replace the manual-enable list (adapter and store mirror). */
  setManuallyEnabled: (origins: string[]) => void;
  /** Local, socket-free identity read for one pin. */
  readIdentity: (pin: EnclavaPinIdentity) => unknown;
  /** Store-only re-verification of every pin's release + digest. */
  verify: () => Promise<Map<string, PromiseSettledResult<void>>>;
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
export async function switchTeeMode(deps: TeeSwitchDeps): Promise<TeeSwitchOutcome> {
  const { mode, pins } = deps;

  // 1. §7.4 step 1: only `required` refuses without loaded trust and a pin.
  if (mode === "required" && (!deps.hasTransport || pins.length === 0)) {
    return {
      status: 409,
      payload: {
        error: "required mode needs loaded Enclava trust and at least one pinned origin",
        error_type: "tee_requires_trust",
        mode,
      },
    };
  }

  const priorEnabled = [...deps.manuallyEnabled];
  const rollbackEnable = () => deps.setManuallyEnabled(priorEnabled);

  let warning: string | undefined;
  if (mode === "auto" && pins.length === 0) warning = "no pins configured; attestation is inactive";
  if (mode === "exclude" && pins.length === 0) warning = "no pins configured; nothing to exclude";

  // 2. required: enable pinned origins that are not explicitly disabled.
  if (mode === "required") {
    const toEnable = pins
      .map((pin) => pin.origin)
      .filter((origin) => !deps.manuallyDisabled.some((url) => SAME_ORIGIN(url, origin)));
    if (toEnable.length === 0) {
      return {
        status: 409,
        payload: {
          error: "no pinned origin would remain eligible (all are manually disabled)",
          error_type: "tee_no_eligible_origin",
          mode,
        },
      };
    }
    const next = [...priorEnabled];
    for (const origin of toEnable) {
      if (!next.some((url) => SAME_ORIGIN(url, origin))) next.push(origin);
    }
    deps.setManuallyEnabled(next);

    // 3. Local identity check: no socket, no verifier, no appraisal.
    const findings = await checkEnclavaIdentities({
      pins,
      readIdentity: deps.readIdentity,
      verify: deps.verify,
    });
    if (findings.length > 0 && !deps.force) {
      rollbackEnable();
      return {
        status: 409,
        payload: {
          error: "pinned origin identity could not be verified locally; pass force to switch anyway",
          error_type: "tee_identity_unverified",
          mode,
          identities: findings,
        },
      };
    }
  }

  // 4. set then persist; revert the client mode if the write fails.
  const previousMode = deps.currentMode();
  deps.setMode(mode);
  try {
    deps.persist(mode);
  } catch (error) {
    deps.setMode(previousMode);
    rollbackEnable();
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
        pinned: pins.map((pin) => pin.origin),
        force: deps.force,
        applies_to: "future requests; in-flight work keeps the mode it started with",
      },
    },
    ...(warning ? { warning } : {}),
  };
}
