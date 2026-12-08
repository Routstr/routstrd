import { expect, test } from "bun:test";
import { createTopUpSweep } from "./topup-sweep";

function capture() {
  const lines = { log: [] as string[], warn: [] as string[] };
  return {
    lines,
    log: {
      log: (message: string) => { lines.log.push(message); },
      warn: (message: string) => { lines.warn.push(message); },
    },
  };
}

test("startup and timer share a pass; later passes retry unresolved top-ups only", async () => {
  const states = new Map<string, "pending" | "settled_cleanup_pending" | "unsent">([
    ["pending", "pending"], ["cleanup", "settled_cleanup_pending"], ["unsent", "unsent"],
  ]);
  const gate = Promise.withResolvers<void>();
  const calls: string[] = [];
  let online = false;
  const sink = capture();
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
  }, sink.log);
  const startup = sweep();
  expect(sweep()).toBe(startup);
  gate.resolve();
  await startup;
  // The stuck deposit names its provider; the token and the adapter's message
  // stay out of the log.
  expect(sink.lines.warn).toEqual([
    "Provider top-up sweep: 1 cleared, 1 not cleared; stuck: provider.",
  ]);
  expect(sink.lines.log).toEqual([]);
  online = true;
  await sweep();
  expect(calls).toEqual(["pending", "cleanup", "pending"]);
  expect(sink.lines.log).toEqual(["Provider top-up sweep: 1 cleared."]);
  expect(sink.lines.warn).toHaveLength(1);
});

test("one provider throwing does not prevent recovery at another", async () => {
  const providers: string[] = [];
  const sink = capture();
  await createTopUpSweep({ getXcashuTokens: () => ({ a: [{ token: "one" }], b: [{ token: "two" }] }) }, {
    getTopUpRecoveryState: () => "pending",
    recoverPendingTopUp: async provider => {
      providers.push(provider);
      if (provider === "a") throw new Error("offline");
      return { success: true };
    },
  }, sink.log)();
  expect(providers).toEqual(["a", "b"]);
  expect(sink.lines.warn).toEqual(["Provider top-up sweep: 1 cleared, 1 not cleared; stuck: a."]);
});

test("several stuck rows at one provider are counted together", async () => {
  const sink = capture();
  await createTopUpSweep({ getXcashuTokens: () => ({ a: [{ token: "one" }, { token: "two" }] }) }, {
    getTopUpRecoveryState: () => "pending",
    recoverPendingTopUp: async () => ({ success: false }),
  }, sink.log)();
  expect(sink.lines.warn).toEqual(["Provider top-up sweep: 0 cleared, 2 not cleared; stuck: a x2."]);
});
