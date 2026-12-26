import { describe, expect, it } from "bun:test";
import { createShutdown } from "./shutdown";

function harness() {
  const calls: string[] = [];
  let drained!: () => void;
  let sdkDone!: () => void;
  const sdk = new Promise<void>((r) => (sdkDone = r));
  const s = createShutdown({
    server: { close: (cb) => { calls.push("server.close"); drained = cb; } },
    drainConfidential: () => { calls.push("drain"); return sdk; },
    closeConfidential: () => calls.push("closeAll"),
    disposeWallet: async () => { calls.push("dispose"); },
    exit: () => calls.push("exit"),
  });
  return { calls, s, drained: () => drained(), sdkDone: () => sdkDone() };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("createShutdown", () => {
  it("closes the confidential connections only after the running requests are done", async () => {
    const { calls, s, drained, sdkDone } = harness();
    expect(s.stopping()).toBe(false);
    s.shutdown();
    expect(s.stopping()).toBe(true);
    await settle();
    expect(calls).toEqual(["drain", "server.close"]);
    drained();
    await settle();
    // A request whose client left still settles: no HTTP request, but a connection.
    expect(calls).toEqual(["drain", "server.close", "drain"]);
    sdkDone();
    await settle();
    expect(calls).toEqual(["drain", "server.close", "drain", "closeAll", "dispose", "exit"]);
  });

  it("a second call ends at once, and only once", async () => {
    const { calls, s, drained } = harness();
    s.shutdown();
    drained();
    s.shutdown();
    s.shutdown();
    await settle();
    expect(calls).toEqual(["drain", "server.close", "drain", "closeAll", "dispose", "exit"]);
  });

  it("a second call while requests still run ends at once", async () => {
    const { calls, s } = harness();
    s.shutdown();
    s.shutdown();
    await settle();
    expect(calls).toEqual(["drain", "server.close", "closeAll", "dispose", "exit"]);
  });
});
