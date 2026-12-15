import {
  normalizeMintUrl,
  type Manager,
  type MeltOperation,
} from "@cashu/coco-core";
import { logger } from "../../utils/logger";

/**
 * BOLT11 payment outcomes for the SDK `WalletAdapter.sendBolt11` contract.
 *
 * `@routstr/sdk@0.6.3` predates `WalletAdapter.sendBolt11` and does not export
 * `Bolt11PaymentResult` yet. This mirrors the SDK union exactly so the adapter
 * member can be added now and line up once the pin moves (then this local
 * declaration can simply be replaced by the SDK import).
 *
 * - `paid`: the mint reported the melt quote `PAID` (settled; never re-pay).
 * - `pending`: the quote is `PENDING` or the outcome is unknown (timeout, lost
 *   response). Sats may already have left; never read this as success or retry.
 * - `failed`: the quote ended `UNPAID` and proofs were reclaimed; no sats
 *   moved. Safe to try another mint or funding path.
 */
export type Bolt11PaymentResult =
  | {
      state: "paid";
      mintUrl: string;
      quoteId: string;
      amount: number;
      unit: "sat" | "msat";
      feePaid?: number;
      changeAmount?: number;
      preimage?: string;
      operationId?: string;
    }
  | {
      state: "pending";
      mintUrl: string;
      quoteId?: string;
      operationId?: string;
    }
  | {
      state: "failed";
      mintUrl?: string;
      quoteId?: string;
      operationId?: string;
      reason?: string;
    };

export interface SendBolt11Options {
  mintUrl?: string;
  /** Maximum mint fee reserve in sats; checked before anything melts. */
  maxFee?: number;
}

/** Minimal subset of coco's melt ops used by this module. */
export type Bolt11MeltSource = Pick<
  Manager["ops"]["melt"],
  "prepare" | "execute" | "get"
> &
  Partial<Pick<Manager["ops"]["melt"], "cancel">>;

export interface SendBolt11FromMeltOptions extends SendBolt11Options {
  /** Mint used when the caller did not pass one (the wallet's default mint). */
  defaultMintUrl?: string | null;
  /** Recovery gate awaited before preparing the melt. */
  waitForRecovery?: (mintUrl: string) => Promise<void>;
}

export interface MeltPaymentFallback {
  mintUrl: string;
  quoteId?: string;
  operationId: string;
  error?: unknown;
}

export function resolveBolt11Mint(
  mintUrl: string | undefined,
  defaultMintUrl: string | null | undefined,
): string {
  const targetMint = mintUrl ? normalizeMintUrl(mintUrl) : defaultMintUrl;
  if (!targetMint) {
    throw new Error("No trusted mint available for Lightning payment");
  }
  return targetMint;
}

/** NUT-05 bolt11 quote units are sat or msat; narrower SDK unit union. */
export function paymentUnit(unit: string): "sat" | "msat" {
  return unit === "msat" ? "msat" : "sat";
}

/**
 * Convert a melt quote's `fee_reserve` (in the quote's `unit`) to sats for
 * comparison against `maxFee`, which is expressed in sats.
 */
export function feeReserveInSats(feeReserve: number, unit: string): number {
  return unit === "msat" ? feeReserve / 1000 : feeReserve;
}

function errorMessage(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  if (typeof error === "string" && error.length > 0) return error;
  return undefined;
}

/**
 * Map a coco melt operation to the SDK outcome union.
 *
 * `operation` is `null` when the operation could not be read after an execute
 * failure; the outcome is then unknown, so it is reported as `pending` (never
 * `paid` and never `failed`).
 */
export function mapMeltOperationToPaymentResult(
  operation: MeltOperation | null,
  fallback: MeltPaymentFallback,
): Bolt11PaymentResult {
  if (!operation) {
    return {
      state: "pending",
      mintUrl: fallback.mintUrl,
      ...(fallback.quoteId !== undefined ? { quoteId: fallback.quoteId } : {}),
      operationId: fallback.operationId,
    };
  }

  switch (operation.state) {
    case "finalized": {
      const preimage = operation.finalizedData?.preimage;
      return {
        state: "paid",
        mintUrl: operation.mintUrl,
        quoteId: operation.quoteId,
        amount: operation.amount,
        unit: paymentUnit(operation.unit),
        ...(operation.effectiveFee !== undefined
          ? { feePaid: operation.effectiveFee }
          : {}),
        ...(operation.changeAmount !== undefined
          ? { changeAmount: operation.changeAmount }
          : {}),
        ...(typeof preimage === "string" && preimage.length > 0
          ? { preimage }
          : {}),
        operationId: operation.id,
      };
    }
    case "pending":
    case "executing":
    case "rolling_back":
      return {
        state: "pending",
        mintUrl: operation.mintUrl,
        quoteId: operation.quoteId,
        operationId: operation.id,
      };
    case "failed":
    case "rolled_back":
      return {
        state: "failed",
        mintUrl: operation.mintUrl,
        quoteId: operation.quoteId,
        operationId: operation.id,
        reason:
          operation.error ??
          errorMessage(fallback.error) ??
          `Melt operation ${operation.state}`,
      };
    case "init":
      return {
        state: "failed",
        mintUrl: operation.mintUrl,
        ...(fallback.quoteId !== undefined
          ? { quoteId: fallback.quoteId }
          : {}),
        operationId: operation.id,
        reason:
          operation.error ??
          errorMessage(fallback.error) ??
          "Melt operation was never prepared",
      };
    case "prepared":
      return {
        state: "failed",
        mintUrl: operation.mintUrl,
        quoteId: operation.quoteId,
        operationId: operation.id,
        reason:
          operation.error ??
          errorMessage(fallback.error) ??
          "Melt operation was never executed",
      };
  }
}

async function cancelPrepared(
  melt: Bolt11MeltSource,
  operationId: string,
  reason: string,
): Promise<void> {
  if (typeof melt.cancel !== "function") return;
  try {
    await melt.cancel(operationId, reason);
  } catch (error) {
    logger.warn("Could not cancel prepared melt operation", {
      operationId,
      error: errorMessage(error),
    });
  }
}

/**
 * Perform one BOLT11 melt and report its outcome in the SDK contract shape.
 *
 * Throws only for refusals before a melt executes: no mint available, quote
 * preparation failure, or `maxFee` below the quote's mint fee reserve (the
 * prepared operation is canceled to release its reserved proofs first, and
 * nothing has melted). Once execute has started, every outcome is returned as
 * `paid`, `pending` or `failed`.
 */
export async function sendBolt11FromMelt(
  melt: Bolt11MeltSource,
  invoice: string,
  options: SendBolt11FromMeltOptions = {},
): Promise<Bolt11PaymentResult> {
  const targetMint = resolveBolt11Mint(options.mintUrl, options.defaultMintUrl);
  await options.waitForRecovery?.(targetMint);

  const prepared = await melt.prepare({
    mintUrl: targetMint,
    method: "bolt11",
    methodData: { invoice },
  });

  if (options.maxFee !== undefined) {
    // `maxFee` caps the quote's NUT-05 fee reserve (`fee_reserve`, converted to
    // sats when the quote is in msat). Swap/input fees are not included. The
    // quote has been created but nothing has melted yet, so refusing here is
    // a pre-melt refusal: cancel to release reserved proofs, then throw so the
    // caller treats the attempt as not dispatched.
    const reserveSats = feeReserveInSats(prepared.fee_reserve, prepared.unit);
    if (!(reserveSats <= options.maxFee)) {
      await cancelPrepared(melt, prepared.id, "Melt fee reserve exceeds maxFee");
      throw new Error(
        `Melt fee reserve (${reserveSats} sat) exceeds maxFee (${options.maxFee} sat)`,
      );
    }
  }

  let operation: MeltOperation | null = null;
  let executionError: unknown;
  try {
    operation = await melt.execute(prepared.id);
  } catch (error) {
    executionError = error;
    try {
      operation = await melt.get(prepared.id);
    } catch (lookupError) {
      logger.warn(
        "Could not reload melt operation after execute failure; payment outcome is unknown",
        {
          operationId: prepared.id,
          error: errorMessage(error),
          lookupError: errorMessage(lookupError),
        },
      );
      operation = null;
    }
    if (operation?.state === "init" || operation?.state === "prepared") {
      // execute threw before the melt left the wallet. Reclaim whatever the
      // prepare reserved so a refused attempt cannot strand proofs.
      await cancelPrepared(
        melt,
        operation.id,
        "Melt execution failed before the melt started",
      );
    }
  }

  const result = mapMeltOperationToPaymentResult(operation, {
    mintUrl: targetMint,
    quoteId: prepared.quoteId,
    operationId: prepared.id,
    error: executionError,
  });
  if (result.state === "pending" && executionError !== undefined) {
    logger.warn(
      "Lightning payment outcome is unknown; leaving the melt pending without retrying",
      {
        mintUrl: result.mintUrl,
        quoteId: result.quoteId,
        operationId: result.operationId,
        error: errorMessage(executionError),
      },
    );
  }
  return result;
}
