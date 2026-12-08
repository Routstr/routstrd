import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Amount, getEncodedToken, type Proof } from "@cashu/cashu-ts";
import { receiveCashuToken } from "./index";

/**
 * Startup receive recovery re-drives coco receive operations keyed by operation
 * id, while a foreground receive de-duplicates under a token hash, so the two
 * can drive the same proofs at once. Every receive must therefore wait for
 * startup recovery to settle, including the SDK's top-up recovery, which only
 * sees the wallet through `receiveCashuToken` and the adapter.
 */

const MINT = "https://mint.example";

function proof(secret: string): Proof {
  return {
    amount: Amount.from(1),
    id: "00cadd580ab9ab9a",
    secret,
    C: `02${createHash("sha256").update(secret).digest("hex")}`,
  };
}

const TOKEN = getEncodedToken({ mint: MINT, unit: "sat", proofs: [proof("gate")] });

test("a receive waits for startup recovery to settle before touching the wallet", async () => {
  const order: string[] = [];
  const settled = Promise.withResolvers<void>();
  const pending = receiveCashuToken({
    whenRecoverySettled: () => {
      order.push("wait");
      return settled.promise;
    },
    receiveCashu: async () => {
      order.push("receive");
      return "Token received";
    },
  }, TOKEN);

  // The receive is parked on the recovery gate, not on the mint.
  await Promise.resolve();
  expect(order).toEqual(["wait"]);

  settled.resolve();
  await expect(pending).resolves.toEqual({
    message: "Token received",
    amount: 1,
    unit: "sat",
  });
  expect(order).toEqual(["wait", "receive"]);
});

test("a wallet that reports no recovery gate still receives", async () => {
  let received = 0;
  await expect(receiveCashuToken({
    receiveCashu: async () => {
      received++;
      return "ok";
    },
  }, TOKEN)).resolves.toMatchObject({ amount: 1 });
  expect(received).toBe(1);
});

test("an undecodable token is refused without waiting for recovery", async () => {
  let waited = false;
  await expect(receiveCashuToken({
    whenRecoverySettled: () => {
      waited = true;
      return Promise.resolve();
    },
    receiveCashu: async () => "unreachable",
  }, "not-a-cashu-token")).rejects.toThrow();
  expect(waited).toBe(false);
});
