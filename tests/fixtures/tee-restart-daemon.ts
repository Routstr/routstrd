// Run the real startup/config/HTTP path without contacting mints or relays.
import { mock } from "bun:test";

mock.module("../../src/daemon/wallet/coco-client", () => ({
  assertLegacyCocodNotRunning: () => {},
  claimLegacyCocodPidFile: () => {},
  stopLegacyCocod: async () => {},
  createCocoClient: async () => ({
    getBalances: async () => ({}),
    getDefaultMint: async () => null,
  }),
}));
mock.module("../../src/daemon/models", () => ({
  createModelService: () => ({
    ensureProvidersBootstrapped: async () => {},
    getRoutstr21Models: async () => [],
  }),
}));

const { runDaemon } = await import("../../src/daemon/index");
await runDaemon();
