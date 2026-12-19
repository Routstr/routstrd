import { describe, expect, it } from "bun:test";
import { createShutdown } from "./shutdown";

function harness() {
  const calls: string[] = [];
  let drained!: () => void;
  const s = createShutdown({
    server: { close: (cb) => { calls.push("server.close"); drained = cb; } },
    drainConfidential: () => calls.push("drain"),
    closeConfidential: () => calls.push("closeAll"),
    disposeWallet: async () => { calls.push("dispose"); },
    exit: () => calls.push("exit"),
  });
  return { calls, s, drained: () => drained() };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("createShutdown", () => {
  it("closes the confidential connections only after the running requests are done", async () => {
    const { calls, s, drained } = harness();
    expect(s.stopping()).toBe(false);
    s.shutdown();
    expect(s.stopping()).toBe(true);
    await settle();
    expect(calls).toEqual(["drain", "server.close"]);
    drained();
    await settle();
    expect(calls).toEqual(["drain", "server.close", "closeAll", "dispose", "exit"]);
  });

  it("a second call ends at once, and only once", async () => {
    const { calls, s, drained } = harness();
    s.shutdown();
    s.shutdown();
    drained();
    s.shutdown();
    await settle();
    expect(calls).toEqual(["drain", "server.close", "closeAll", "dispose", "exit"]);
  });
});
