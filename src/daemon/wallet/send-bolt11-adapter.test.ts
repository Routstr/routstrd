import { describe, expect, it, mock } from "bun:test";
import { createWalletAdapter } from "./index";
import type { WalletClient } from "./wallet-client";
import type { Bolt11PaymentResult } from "./send-bolt11";

const MINT = "https://mint.example";
const OTHER_MINT = "https://other.example";

function paidResult(overrides: Partial<Extract<Bolt11PaymentResult, { state: "paid" }>> = {}) {
  return {
    state: "paid" as const,
    mintUrl: MINT,
    quoteId: "quote-1",
    amount: 210,
    unit: "sat" as const,
    feePaid: 2,
    changeAmount: 1,
    operationId: "op-1",
    ...overrides,
  };
}

async function makeAdapter(sendBolt11Detailed?: WalletClient["sendBolt11Detailed"]) {
  const client = {
    getBalances: async () => ({ [MINT]: 500 }),
    getDefaultMint: async () => MINT,
    ...(sendBolt11Detailed ? { sendBolt11Detailed } : {}),
  } as unknown as WalletClient;
  return createWalletAdapter({ walletClient: client });
}

describe("walletAdapter.sendBolt11", () => {
  it("delegates to the wallet client's detailed melt and returns the outcome union", async () => {
    const detailed = mock(async () => paidResult());
    const adapter = await makeAdapter(detailed);

    expect(typeof adapter.sendBolt11).toBe("function");
    const result = await adapter.sendBolt11!("lnbc1invoice", {
      mintUrl: OTHER_MINT,
      maxFee: 5,
      expectedAmountSats: 210,
    });

    expect(detailed).toHaveBeenCalledWith("lnbc1invoice", {
      mintUrl: OTHER_MINT,
      maxFee: 5,
      expectedAmountSats: 210,
    });
    expect(result).toEqual(paidResult());
  });

  it("uses the adapter's active mint when options.mintUrl is omitted", async () => {
    const detailed = mock(async () => paidResult());
    const adapter = await makeAdapter(detailed);

    await adapter.sendBolt11!("lnbc1invoice");

    expect(detailed).toHaveBeenCalledWith("lnbc1invoice", { mintUrl: MINT });
  });

  it("propagates a pre-quote refusal (throw) from the wallet client", async () => {
    const detailed = mock(async (): Promise<Bolt11PaymentResult> => {
      throw new Error("No trusted mint available for Lightning payment");
    });
    const adapter = await makeAdapter(detailed);

    await expect(adapter.sendBolt11!("lnbc1invoice")).rejects.toThrow(
      "No trusted mint available for Lightning payment",
    );
  });

  it("omits sendBolt11 when the wallet client cannot report melt outcomes", async () => {
    const adapter = await makeAdapter();
    expect("sendBolt11" in adapter).toBe(false);
    expect(adapter.sendBolt11).toBeUndefined();
  });
});
