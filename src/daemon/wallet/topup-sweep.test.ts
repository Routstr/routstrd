import { expect, test } from "bun:test";
import { createTopUpSweep } from "./topup-sweep";

test("startup and timer share a pass; later passes retry unresolved top-ups only", async () => {
  const states = new Map<string, "pending" | "settled_cleanup_pending" | "unsent">([
    ["pending", "pending"], ["cleanup", "settled_cleanup_pending"], ["unsent", "unsent"],
  ]);
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  let online = false;
  const sweep = createTopUpSweep({ getXcashuTokens: () => ({
    provider: ["bootstrap", "pending", "cleanup", "unsent"].map(token => ({ token })),
  }) }, {
    getTopUpRecoveryState: (_, token) => states.get(token),
    recoverPendingTopUp: async (_, token) => {
      calls.push(token);
      await gate.promise;
      if (token === "pending" && !online) return { success: false };
      states.delete(token);
      return { success: true };
    },
  });
  const startup = sweep();
  expect(sweep()).toBe(startup);
  gate.resolve();
  await startup;
  online = true;
  await sweep();
  expect(calls).toEqual(["pending", "cleanup", "pending"]);
});

test("one provider throwing does not prevent recovery at another", async () => {
  const providers: string[] = [];
  await createTopUpSweep({ getXcashuTokens: () => ({ a: [{ token: "one" }], b: [{ token: "two" }] }) }, {
    getTopUpRecoveryState: () => "pending",
    recoverPendingTopUp: async provider => {
      providers.push(provider);
      if (provider === "a") throw new Error("offline");
      return { success: true };
    },
  })();
  expect(providers).toEqual(["a", "b"]);
});
