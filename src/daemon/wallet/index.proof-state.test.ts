import { describe, expect, it } from "bun:test";
import { Amount, getEncodedToken, type Proof } from "@cashu/cashu-ts";
import { createWalletAdapter } from "./index";
import type { WalletClient } from "./wallet-client";

const MINT = "https://mint.example";
const OTHER_MINT = "https://other.example";
/** V4 short keyset id: metadata reads it, getDecodedToken(token, []) cannot. */
const SHORT_KEYSET = `01${"a".repeat(64)}`;

function proof(secret: string, amount = 1): Proof {
  return {
    amount: Amount.from(amount),
    id: SHORT_KEYSET,
    secret,
    C: `02${"b".repeat(64)}`,
  };
}

function token(proofs: Proof[], mint = MINT): string {
  return getEncodedToken({ mint, unit: "sat", proofs });
}

type CheckProofsSpent = NonNullable<WalletClient["checkParkedProofsSpent"]>;

async function makeAdapter(check?: CheckProofsSpent) {
  const calls: Array<Parameters<CheckProofsSpent>> = [];
  const client = {
    ...(check
      ? {
          checkParkedProofsSpent: (...args: Parameters<CheckProofsSpent>) => {
            calls.push(args);
            return check(...args);
          },
        }
      : {}),
  } as unknown as WalletClient;
  return { adapter: await createWalletAdapter({ walletClient: client }), calls };
}

describe("walletAdapter.checkTokenProofsSpent", () => {
  it("checks every token proof and returns only the mint-confirmed secrets", async () => {
    const tokenProofs = [proof("a", 8), proof("b", 16)];
    const { adapter, calls } = await makeAdapter(async () => new Set(["b"]));

    const spent = await adapter.checkTokenProofsSpent(
      OTHER_MINT,
      token(tokenProofs),
    );

    expect(spent).toEqual(new Set(["b"]));
    // The token's own mint wins over the caller-provided URL.
    expect(calls).toEqual([
      [MINT, tokenProofs.map(({ secret }) => ({ id: "", secret }))],
    ]);
  });

  it("returns an empty set, without asking the mint, for an undecodable token", async () => {
    const { adapter, calls } = await makeAdapter(async () => new Set(["a"]));
    expect(
      await adapter.checkTokenProofsSpent(MINT, "not-a-cashu-token"),
    ).toEqual(new Set());
    expect(calls).toHaveLength(0);
  });

  it("returns an empty set when the wallet cannot check proof states", async () => {
    const { adapter } = await makeAdapter();
    expect(
      await adapter.checkTokenProofsSpent(MINT, token([proof("a")])),
    ).toEqual(new Set());
  });

  it("propagates mint failures so the SDK records the state as unknown", async () => {
    const { adapter } = await makeAdapter(async () => {
      throw new Error("checkstate timeout");
    });
    await expect(
      adapter.checkTokenProofsSpent(MINT, token([proof("a")])),
    ).rejects.toThrow("checkstate timeout");
  });
});
