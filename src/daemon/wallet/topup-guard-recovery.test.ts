import { describe, expect, it } from "bun:test";
import { BalanceManager, noopLogger } from "@routstr/sdk/bun";
import {
  createDiscoveryAdapterFromStore,
  createMemoryDriver,
  createSdkStore,
  createStorageAdapterFromStore,
} from "@routstr/sdk/storage";
import { Amount, getEncodedToken, type Proof } from "@cashu/cashu-ts";
import { createWalletAdapter } from "./index";
import type { WalletClient } from "./wallet-client";

const MINT = "https://mint.cubabitcoin.org";
const BASE_URL = "https://provider.example/";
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

/**
 * Build the real SDK stack around the adapter under test, with a ledger row in
 * the same shape production leaves behind: token stored, state "pending".
 */
async function setup(reportSpent: "all" | "some") {
  const token = getEncodedToken({
    mint: MINT,
    unit: "sat",
    proofs: [proof("secret-a", 8), proof("secret-b", 16)],
  });
  const proofsChecked: Array<Array<{ id: string; secret: string }>> = [];
  const walletClient = {
    getBalances: async () => ({ [MINT]: 0 }),
    // The reclaim attempt must fail; otherwise the SDK clears the row as
    // "reclaimed" and never reaches the proof-state hook.
    receiveCashu: async () => {
      throw new Error("proofs already spent");
    },
    checkParkedProofsSpent: async (
      _mintUrl: string,
      proofs: Array<{ id: string; secret: string }>,
    ) => {
      proofsChecked.push(proofs);
      const secrets = proofs.map(({ secret }) => secret);
      return new Set(reportSpent === "all" ? secrets : secrets.slice(0, 1));
    },
  } as unknown as WalletClient;

  const wallet = await createWalletAdapter({ walletClient });
  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  await hydrate;
  const storage = createStorageAdapterFromStore(store);
  const discovery = createDiscoveryAdapterFromStore(store);
  storage.addXcashuToken(BASE_URL, token);
  storage.setXcashuTopUpState!(BASE_URL, token, "pending");
  const manager = new BalanceManager(
    wallet,
    storage,
    discovery,
    undefined,
    noopLogger,
  );
  return { manager, storage, token, proofsChecked };
}

describe("pending top-up proof-state recovery", () => {
  it("clears the guard when the mint reports every proof spent", async () => {
    const { manager, storage, token, proofsChecked } = await setup("all");

    expect(() => manager.assertNoUnresolvedTopUp(BASE_URL)).toThrow();

    expect(await manager.recoverPendingTopUp(BASE_URL, token)).toMatchObject({
      success: true,
      cleared: "proof_state_spent",
      proofState: "all_spent",
    });

    // The hook was reached with both token proofs (id is irrelevant to NUT-07).
    expect(proofsChecked).toEqual([
      [
        { id: "", secret: "secret-a" },
        { id: "", secret: "secret-b" },
      ],
    ]);
    expect(() => manager.assertNoUnresolvedTopUp(BASE_URL)).not.toThrow();
    expect(storage.getXcashuTokensForBaseUrl(BASE_URL)).toEqual([]);
  });

  it("keeps the guard when only some proofs are reported spent", async () => {
    const { manager, storage, token } = await setup("some");

    expect(await manager.recoverPendingTopUp(BASE_URL, token)).toMatchObject({
      success: false,
      proofState: "mixed",
    });

    expect(() => manager.assertNoUnresolvedTopUp(BASE_URL)).toThrow();
    expect(storage.getXcashuTokensForBaseUrl(BASE_URL)).toEqual([
      expect.objectContaining({ token, topUpState: "pending", topUpPending: true }),
    ]);
  });
});
