import { describe, expect, it, mock, spyOn } from "bun:test";
import { logger } from "../../utils/logger";
import type { MeltOperation } from "@cashu/coco-core";
import {
  amountInSats,
  feeReserveInSats,
  mapMeltOperationToPaymentResult,
  sendBolt11FromMelt,
  type Bolt11MeltSource,
} from "./send-bolt11";

const MINT = "https://mint.example";

function operation(
  overrides: Record<string, unknown> & { state?: MeltOperation["state"] },
): MeltOperation {
  return {
    id: "op-1",
    mintUrl: MINT,
    method: "bolt11",
    methodData: { invoice: "lnbc1test" },
    state: "prepared",
    createdAt: 1,
    updatedAt: 1,
    unit: "sat",
    needsSwap: false,
    amount: 210,
    fee_reserve: 3,
    quoteId: "quote-1",
    swap_fee: 0,
    inputAmount: 213,
    inputProofSecrets: ["secret-a"],
    changeOutputData: { keep: [], send: [] },
    ...overrides,
  } as MeltOperation;
}

function fakeMelt(options: {
  prepared?: MeltOperation;
  execute?: () => Promise<MeltOperation>;
  get?: (id: string) => Promise<MeltOperation | null>;
} = {}): {
  melt: Bolt11MeltSource;
  prepare: ReturnType<typeof mock>;
  execute: ReturnType<typeof mock>;
  get: ReturnType<typeof mock>;
  cancel: ReturnType<typeof mock>;
} {
  const prepare = mock(async () => options.prepared ?? operation({ state: "prepared" }));
  const execute = mock(
    options.execute ??
      (async () => operation({ state: "finalized" } as never)),
  );
  const get = mock(
    options.get ??
      (async (id: string) => operation({ id, state: "pending" } as never)),
  );
  const cancel = mock(async () => {});
  return {
    melt: { prepare, execute, get, cancel } as unknown as Bolt11MeltSource,
    prepare,
    execute,
    get,
    cancel,
  };
}

describe("melt outcome mapping", () => {
  it("maps finalized to paid with quote, unit, fee, change and operationId", () => {
    const result = mapMeltOperationToPaymentResult(
      operation({
        state: "finalized",
        quoteId: "quote-1",
        amount: 210,
        unit: "sat",
        effectiveFee: 2,
        changeAmount: 1,
        finalizedData: { preimage: "ab".repeat(32) },
      }),
      { mintUrl: MINT, quoteId: "quote-1", operationId: "op-1" },
    );
    expect(result).toEqual({
      state: "paid",
      mintUrl: MINT,
      quoteId: "quote-1",
      amount: 210,
      unit: "sat",
      feePaid: 2,
      changeAmount: 1,
      preimage: "ab".repeat(32),
      operationId: "op-1",
    });
  });

  it("keeps paid when the mint supplied no preimage and keeps msat unit", () => {
    const result = mapMeltOperationToPaymentResult(
      operation({
        state: "finalized",
        unit: "msat",
        amount: 210_000,
        effectiveFee: 100,
      }),
      { mintUrl: MINT, quoteId: "quote-1", operationId: "op-1" },
    );
    expect(result).toMatchObject({
      state: "paid",
      unit: "msat",
      amount: 210_000,
      feePaid: 100,
    });
    expect("preimage" in result).toBe(false);
  });

  for (const state of ["pending", "executing", "rolling_back"] as const) {
    it(`maps ${state} to pending with quote and operation ids`, () => {
      const result = mapMeltOperationToPaymentResult(
        operation({ state }),
        { mintUrl: MINT, quoteId: "quote-1", operationId: "op-1" },
      );
      expect(result).toEqual({
        state: "pending",
        mintUrl: MINT,
        quoteId: "quote-1",
        operationId: "op-1",
      });
    });
  }

  for (const state of ["failed", "rolled_back"] as const) {
    it(`maps ${state} to failed with reason`, () => {
      const result = mapMeltOperationToPaymentResult(
        operation({ state, error: "quote expired" }),
        { mintUrl: MINT, quoteId: "quote-1", operationId: "op-1" },
      );
      expect(result).toEqual({
        state: "failed",
        mintUrl: MINT,
        quoteId: "quote-1",
        operationId: "op-1",
        reason: "quote expired",
      });
    });
  }

  it("falls back to the execution error and then the state for a failed reason", () => {
    const withError = mapMeltOperationToPaymentResult(
      operation({ state: "rolled_back" }),
      {
        mintUrl: MINT,
        quoteId: "quote-1",
        operationId: "op-1",
        error: new Error("mint refused"),
      },
    );
    expect(withError).toMatchObject({
      state: "failed",
      reason: "mint refused",
    });

    const withoutError = mapMeltOperationToPaymentResult(
      operation({ state: "failed" }),
      { mintUrl: MINT, quoteId: "quote-1", operationId: "op-1" },
    );
    expect(withoutError).toMatchObject({
      state: "failed",
      reason: "Melt operation failed",
    });
  });

  it("treats an unreadable operation after a failure as unknown (pending), never paid or failed", () => {
    const result = mapMeltOperationToPaymentResult(null, {
      mintUrl: MINT,
      quoteId: "quote-1",
      operationId: "op-1",
      error: new Error("lost response"),
    });
    expect(result).toEqual({
      state: "pending",
      mintUrl: MINT,
      quoteId: "quote-1",
      operationId: "op-1",
    });
  });
});

describe("sendBolt11FromMelt", () => {
  it("prepares and executes one melt and returns the paid outcome", async () => {
    const paid = operation({
      state: "finalized",
      effectiveFee: 1,
      changeAmount: 2,
      finalizedData: { preimage: "cd".repeat(32) },
    });
    const { melt, prepare, execute } = fakeMelt({
      execute: async () => paid,
    });
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: `${MINT}/`,
      defaultMintUrl: "https://other.example",
    });

    expect(prepare).toHaveBeenCalledWith({
      mintUrl: MINT,
      method: "bolt11",
      methodData: { invoice: "lnbc1invoice" },
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith("op-1");
    expect(result).toMatchObject({
      state: "paid",
      mintUrl: MINT,
      quoteId: "quote-1",
      amount: 210,
      unit: "sat",
      feePaid: 1,
      changeAmount: 2,
      operationId: "op-1",
    });
  });

  it("uses the wallet default mint when options.mintUrl is omitted", async () => {
    const { melt, prepare } = fakeMelt();
    await sendBolt11FromMelt(melt, "lnbc1invoice", {
      defaultMintUrl: "https://default.example",
    });
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ mintUrl: "https://default.example" }),
    );
  });

  it("throws before preparing when no mint is available", async () => {
    const { melt, prepare, execute } = fakeMelt();
    await expect(
      sendBolt11FromMelt(melt, "lnbc1invoice", { defaultMintUrl: null }),
    ).rejects.toThrow("No trusted mint available for Lightning payment");
    expect(prepare).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("awaits the recovery gate for the target mint before preparing", async () => {
    const order: string[] = [];
    const waitForRecovery = mock(async (mintUrl: string) => {
      order.push(`recovery:${mintUrl}`);
    });
    const { melt, prepare } = fakeMelt();
    prepare.mockImplementation(async () => {
      order.push("prepare");
      return operation({ state: "prepared" });
    });
    await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
      waitForRecovery,
    });
    expect(order).toEqual([`recovery:${MINT}`, "prepare"]);
  });

  it("maps a PENDING execute result to pending without retrying", async () => {
    const { melt, execute } = fakeMelt({
      execute: async () => operation({ state: "pending" }),
    });
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
    });
    expect(result).toEqual({
      state: "pending",
      mintUrl: MINT,
      quoteId: "quote-1",
      operationId: "op-1",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("reloads the operation and returns failed when execute throws after a UNPAID melt", async () => {
    const rolledBack = operation({
      state: "rolled_back",
      error: "quote expired",
    });
    const { melt, execute, get, cancel } = fakeMelt({
      execute: async () => {
        throw new Error("Melt execution failed");
      },
      get: async () => rolledBack,
    });
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("op-1");
    expect(cancel).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: "failed",
      quoteId: "quote-1",
      operationId: "op-1",
      reason: "quote expired",
    });
  });

  it("returns pending, never failed, when execute throws and the operation cannot be read", async () => {
    const { melt, cancel } = fakeMelt({
      execute: async () => {
        throw new Error("timeout");
      },
      get: async () => {
        throw new Error("database busy");
      },
    });
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(result).toEqual({
      state: "pending",
      mintUrl: MINT,
      quoteId: "quote-1",
      operationId: "op-1",
    });
  });

  it("cancels and returns failed when execute threw before leaving prepared", async () => {
    let cancelled = false;
    const { melt, cancel } = fakeMelt({
      execute: async () => {
        throw new Error("mint unreachable before melt");
      },
      get: async () =>
        cancelled
          ? operation({ state: "rolled_back", error: "melt never started" })
          : operation({ state: "prepared" }),
    });
    cancel.mockImplementation(async () => {
      cancelled = true;
    });
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(
      "op-1",
      "Melt execution failed before the melt started",
    );
    expect(result).toMatchObject({
      state: "failed",
      reason: "melt never started",
    });
  });

  it("returns pending, not failed, when cancellation fails after an execute failure", async () => {
    const { melt, execute, cancel, get } = fakeMelt({
      execute: async () => {
        throw new Error("execute failed");
      },
      get: async () => operation({ state: "prepared" }),
    });
    cancel.mockRejectedValueOnce(new Error("lock held"));
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      state: "pending",
      mintUrl: MINT,
      quoteId: "quote-1",
      operationId: "op-1",
    });
  });

  it("does not attempt to cancel an init operation (coco cancel rejects init)", async () => {
    const { melt, cancel } = fakeMelt({
      execute: async () => {
        throw new Error("execute failed");
      },
      get: async () => operation({ state: "init" } as never),
    });
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
    });
    expect(cancel).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: "failed" });
  });

  it("refuses a quote whose prepared amount does not match expectedAmountSats", async () => {
    const { melt, prepare, execute, get, cancel } = fakeMelt({
      prepared: operation({ state: "prepared", amount: 210 }),
    });
    await expect(
      sendBolt11FromMelt(melt, "lnbc1invoice", {
        mintUrl: MINT,
        expectedAmountSats: 100,
      }),
    ).rejects.toThrow("does not match expectedAmountSats");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(
      "op-1",
      "Melt amount does not match expectedAmountSats",
    );
  });

  it("allows a quote whose prepared amount matches expectedAmountSats", async () => {
    const { melt, execute } = fakeMelt({
      prepared: operation({ state: "prepared", amount: 210 }),
      execute: async () => operation({ state: "finalized" }),
    });
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
      expectedAmountSats: 210,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.state).toBe("paid");
  });

  it("compares expectedAmountSats against an msat quote amount in sats", async () => {
    expect(amountInSats(210_000, "msat")).toBe(210);
    expect(amountInSats(210, "sat")).toBe(210);

    const mismatch = fakeMelt({
      prepared: operation({
        state: "prepared",
        unit: "msat",
        amount: 210_000,
      }),
    });
    await expect(
      sendBolt11FromMelt(mismatch.melt, "lnbc1invoice", {
        mintUrl: MINT,
        expectedAmountSats: 211,
      }),
    ).rejects.toThrow("does not match expectedAmountSats");
    expect(mismatch.execute).not.toHaveBeenCalled();

    const match = fakeMelt({
      prepared: operation({
        state: "prepared",
        unit: "msat",
        amount: 210_000,
      }),
      execute: async () =>
        operation({ state: "finalized", unit: "msat", amount: 210_000 }),
    });
    const result = await sendBolt11FromMelt(match.melt, "lnbc1invoice", {
      mintUrl: MINT,
      expectedAmountSats: 210,
    });
    expect(match.execute).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ state: "paid", unit: "msat" });
  });

  it("rejects an invalid expectedAmountSats before preparing", async () => {
    for (const expectedAmountSats of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { melt, prepare, execute } = fakeMelt();
      await expect(
        sendBolt11FromMelt(melt, "lnbc1invoice", {
          mintUrl: MINT,
          expectedAmountSats,
        }),
      ).rejects.toThrow("expectedAmountSats");
      expect(prepare).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    }
  });

  it("returns pending when amount refusal cancellation fails and proofs stay reserved", async () => {
    const { melt, execute, cancel } = fakeMelt({
      prepared: operation({ state: "prepared", amount: 210 }),
      get: async () => operation({ state: "prepared", amount: 210 }),
    });
    cancel.mockRejectedValueOnce(new Error("lock held"));
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
      expectedAmountSats: 100,
    });
    expect(result).toEqual({
      state: "pending",
      mintUrl: MINT,
      quoteId: "quote-1",
      operationId: "op-1",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("returns pending when maxFee refusal cancellation fails and proofs stay reserved", async () => {
    const { melt, execute, cancel } = fakeMelt({
      prepared: operation({ state: "prepared", fee_reserve: 11 }),
      get: async () => operation({ state: "prepared", fee_reserve: 11 }),
    });
    cancel.mockRejectedValueOnce(new Error("lock held"));
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
      maxFee: 10,
    });
    expect(result).toEqual({
      state: "pending",
      mintUrl: MINT,
      quoteId: "quote-1",
      operationId: "op-1",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("throws a fee refusal if cancellation failed but the operation is confirmed rolled back", async () => {
    const { melt, execute, cancel } = fakeMelt({
      prepared: operation({ state: "prepared", fee_reserve: 11 }),
      get: async () => operation({ state: "rolled_back" }),
    });
    cancel.mockRejectedValueOnce(new Error("lock held"));
    await expect(
      sendBolt11FromMelt(melt, "lnbc1invoice", {
        mintUrl: MINT,
        maxFee: 10,
      }),
    ).rejects.toThrow("exceeds maxFee");
    expect(execute).not.toHaveBeenCalled();
  });

  it("logs only a controlled error category, never raw error text containing invoice secrets", async () => {
    const warn = spyOn(logger, "warn");
    try {
      const secret = "lnbc1secretinvoice";
      const customError = (message: string) =>
        Object.assign(new Error(message), { name: "ProviderMintError" });
      const { melt, cancel } = fakeMelt({
        execute: async () => {
          throw customError(secret);
        },
        get: async () => {
          throw customError(`lookup failed for ${secret}`);
        },
      });
      cancel.mockRejectedValueOnce(customError(`cancel failed for ${secret}`));

      const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
        mintUrl: MINT,
      });
      expect(result.state).toBe("pending");
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(secret);
      expect(logged).toContain("unknown_error");
    } finally {
      warn.mockRestore();
    }
  });

  it("refuses a quote whose fee reserve exceeds maxFee before execute", async () => {
    const { melt, prepare, execute, get, cancel } = fakeMelt({
      prepared: operation({ state: "prepared", fee_reserve: 11 }),
    });
    await expect(
      sendBolt11FromMelt(melt, "lnbc1invoice", {
        mintUrl: MINT,
        maxFee: 10,
      }),
    ).rejects.toThrow("exceeds maxFee");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    // The prepared quote is canceled so its reserved proofs are released.
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith("op-1", "Melt fee reserve exceeds maxFee");
  });

  it("compares maxFee against the fee reserve in sats when the quote is in msat", () => {
    expect(feeReserveInSats(1_000, "msat")).toBe(1);
    expect(feeReserveInSats(3, "sat")).toBe(3);
  });

  it("allows a quote whose fee reserve equals maxFee", async () => {
    const { melt, execute } = fakeMelt({
      prepared: operation({ state: "prepared", fee_reserve: 10 }),
      execute: async () => operation({ state: "finalized" }),
    });
    const result = await sendBolt11FromMelt(melt, "lnbc1invoice", {
      mintUrl: MINT,
      maxFee: 10,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.state).toBe("paid");
  });

  it("compares an msat quote's fee reserve against maxFee in sats", async () => {
    const { melt, execute } = fakeMelt({
      prepared: operation({
        state: "prepared",
        unit: "msat",
        fee_reserve: 5_000,
      }),
    });
    await expect(
      sendBolt11FromMelt(melt, "lnbc1invoice", { mintUrl: MINT, maxFee: 4 }),
    ).rejects.toThrow("exceeds maxFee");
    expect(execute).not.toHaveBeenCalled();

    const allowed = fakeMelt({
      prepared: operation({
        state: "prepared",
        unit: "msat",
        fee_reserve: 5_000,
      }),
      execute: async () => operation({ state: "finalized", unit: "msat" }),
    });
    const result = await sendBolt11FromMelt(allowed.melt, "lnbc1invoice", {
      mintUrl: MINT,
      maxFee: 5,
    });
    expect(allowed.execute).toHaveBeenCalledTimes(1);
    expect(result.state).toBe("paid");
  });
});
