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

export function isTeeEligible(mode: TeeMode, pinned: boolean): boolean {
  return mode === "required" ? pinned : mode === "exclude" ? !pinned : true;
}

/** `tee: { mode, pinned, eligible }` for /status and /providers. */
export interface TeeSurface {
  mode: TeeMode;
  pinned: string[];
  eligible: string[];
}

export function teeSurface(
  mode: TeeMode,
  pinnedOrigins: readonly string[],
  allOrigins: readonly string[],
): TeeSurface {
  const pinned = [...pinnedOrigins];
  const eligible = allOrigins.filter((origin) => isTeeEligible(mode, pinned.includes(origin)));
  return { mode, pinned, eligible: [...new Set(eligible)] };
}

/**
 * The trust a running daemon actually loaded: identity-only pins plus the
 * optional verifier override. Switching to `required` must not vouch for a
 * trust set the process never loaded, so this is compared with config.json.
 */
export interface EnclavaLoadedTrust {
  pins: readonly {
    origin: string;
    coordinate: string;
    releasePubkey: string;
    imageRepository: string;
    ttlMs?: number;
  }[];
  verifier?: { jsPath: string; jsSha256: string; wasmPath: string; wasmSha256: string };
}

/** config.json holds different Enclava trust than this process loaded. */
export class EnclavaTrustChangedError extends Error {
  constructor() {
    super(
      "Enclava trust in config.json differs from the trust this daemon loaded at startup. " +
        "Restart the daemon to apply the new Enclava trust, then switch to required; nothing was changed.",
    );
    this.name = "EnclavaTrustChangedError";
  }
}

const canonicalOrigin = (origin: string): string => {
  try {
    return new URL(origin).origin;
  } catch {
    return origin;
  }
};

/**
 * Stable text for one trust set: canonical origins, pins sorted by origin, and
 * lowercase verifier hashes. Paths are compared verbatim -- resolving them here
 * would make the answer depend on the daemon's working directory.
 */
export function normalizeEnclavaTrust(spec: EnclavaLoadedTrust | undefined): string {
  const pins = (spec?.pins ?? [])
    .map((pin) =>
      JSON.stringify({
        origin: canonicalOrigin(pin.origin),
        coordinate: pin.coordinate,
        releasePubkey: pin.releasePubkey,
        imageRepository: pin.imageRepository,
        ...(pin.ttlMs === undefined ? {} : { ttlMs: pin.ttlMs }),
      }),
    )
    .sort();
  const verifier = spec?.verifier && {
    jsPath: spec.verifier.jsPath,
    jsSha256: spec.verifier.jsSha256.toLowerCase(),
    wasmPath: spec.verifier.wasmPath,
    wasmSha256: spec.verifier.wasmSha256.toLowerCase(),
  };
  return JSON.stringify({ pins, verifier: verifier ?? null });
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

export interface TeeSwitchDeps<Pin extends { origin: string }> {
  mode: TeeMode;
  force: boolean;
  pins: readonly Pin[];
  hasTransport: boolean;
  /** Origins the operator explicitly disabled; never overridden. */
  manuallyDisabled: readonly string[];
  manuallyEnabled: readonly string[];
  /** Replace the manual-enable list (adapter and store mirror). */
  setManuallyEnabled: (origins: string[]) => void;
  /** Store-only SDK check of the pinned node listing and its referenced release; not a live appraisal. */
  verify: (pin: Pin) => EnclavaPinIdentityCheck;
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
export function switchTeeMode<Pin extends { origin: string }>(deps: TeeSwitchDeps<Pin>): TeeSwitchOutcome {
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
  let enableChanged = false;
  const rollbackEnable = () => {
    if (enableChanged) deps.setManuallyEnabled(priorEnabled);
  };

  let warning: string | undefined;
  if (mode === "auto" && pins.length === 0) warning = "no pins configured; attestation is inactive";
  if (mode === "exclude" && pins.length === 0) warning = "no pins configured; nothing to exclude";

  const previousMode = deps.currentMode();
  let modeChanged = false;
  try {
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
      if (next.length !== priorEnabled.length) {
        enableChanged = true;
        deps.setManuallyEnabled(next);
      }

      // 3. Local identity check: no socket, no verifier, no appraisal.
      const findings = checkEnclavaIdentities(pins, deps.verify);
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
      if (findings.length > 0) warning = "some pins failed the local identity check; requests to them may be refused";
    }

    // 4. set then persist; revert the client mode if either fails.
    modeChanged = true;
    deps.setMode(mode);
    deps.persist(mode);
  } catch (error) {
    if (modeChanged) deps.setMode(previousMode);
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
        ...(warning ? { warning } : {}),
        applies_to: "future requests; in-flight work keeps the mode it started with",
      },
    },
    ...(warning ? { warning } : {}),
  };
}
