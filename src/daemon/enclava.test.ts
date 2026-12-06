import { describe, expect, test, vi } from "bun:test";
import { RoutstrClient } from "@routstr/sdk/bun";
import { primeEnclavaOrLog, primeEnclavaProviders, type PrimingLogger } from "./enclava";

const logger = (): PrimingLogger & { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } => ({
  warn: vi.fn(),
  error: vi.fn(),
});

describe("primeEnclavaProviders", () => {
  test("warns once per rejected origin and not for fulfilled ones", async () => {
    const log = logger();
    await primeEnclavaProviders(
      async () =>
        new Map([
          ["https://a.example", { status: "rejected", reason: new Error("no announcement") }],
          ["https://b.example", { status: "fulfilled", value: void 0 }],
        ]),
      log,
    );
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]![0]).toContain("https://a.example");
    expect(log.warn.mock.calls[0]![0]).toContain("no announcement");
    expect(log.error).not.toHaveBeenCalled();
  });

  test("propagates a failure of priming itself", async () => {
    const log = logger();
    await expect(
      primeEnclavaProviders(async () => { throw new Error("relay down"); }, log),
    ).rejects.toThrow("relay down");
  });
});

describe("primeEnclavaOrLog", () => {
  test("without a transport it is a no-op", async () => {
    const log = logger();
    await primeEnclavaOrLog(undefined, log, "startup");
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  test("a priming failure is logged with the phase and never thrown (startup still listens, routing continues)", async () => {
    const log = logger();
    await expect(
      primeEnclavaOrLog(async () => { throw new Error("relay down"); }, log, "startup"),
    ).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]![0]).toBe("Enclava priming failed during startup:");
    expect(String(log.error.mock.calls[0]![1])).toContain("relay down");
  });

  test("a successful prime logs nothing", async () => {
    const log = logger();
    await primeEnclavaOrLog(async () => {}, log, "scheduled refresh");
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe("the SDK primitive the daemon's priming relies on", () => {
  test("client.primeEnclavaProviders() asks the transport to prime, which loads the pinned identity", async () => {
    // A fake transport records what the daemon's prime call reaches. The
    // real transport's prime loads the signed identity via the model manager
    // (readEnclavaIdentity would otherwise throw "prime Enclava discovery"
    // at request time under required).
    const prime = vi.fn(async () => new Map<string, PromiseSettledResult<void>>());
    const transport = {
      pinnedOrigins: () => ["https://p.example"],
      isPinned: (o: string) => o === "https://p.example",
      fetch: (() => { throw new Error("unused"); }) as never,
      assertReady: async () => {},
      prime,
    };
    const client = new RoutstrClient({} as never, {} as never, {} as never, "min", "apikeys", {
      enclava: { mode: "required", transport },
    });
    await primeEnclavaProviders(() => client.primeEnclavaProviders(), logger());
    expect(prime).toHaveBeenCalledWith(false);
    expect(prime).toHaveBeenCalledTimes(1);
  });

  test("with a transport, the daemon's prime reaches transport.prime once per phase", async () => {
    // The SDK's transport.prime is what calls modelManager.primeEnclavaIdentity
    // with the pinned coordinate (covered by the SDK's own tests). What the
    // daemon must guarantee is that its two phases reach it; a recording
    // transport stands in for the real one, which needs loaded WASM trust.
    const COORDINATE = `38421:${"ab".repeat(32)}:3`;
    const ORIGIN = "https://p.example";
    const primed: { coordinate: string; origin: string; force: boolean }[] = [];
    const transport = {
      pinnedOrigins: () => [ORIGIN],
      isPinned: (o: string) => o === ORIGIN,
      fetch: (() => { throw new Error("unused"); }) as never,
      assertReady: async () => {},
      prime: async (force: boolean) => {
        primed.push({ coordinate: COORDINATE, origin: ORIGIN, force });
        return new Map<string, PromiseSettledResult<void>>([[ORIGIN, { status: "fulfilled", value: void 0 }]]);
      },
    };
    const client = new RoutstrClient({} as never, {} as never, {} as never, "min", "apikeys", {
      enclava: { mode: "required", transport },
    });
    const prime = (force?: boolean) => client.primeEnclavaProviders(force);
    // Startup and one scheduled pass: two phases, two primes. Neither forces
    // a re-read of cached evidence.
    await primeEnclavaOrLog(() => primeEnclavaProviders(prime, logger()), logger(), "startup");
    await primeEnclavaOrLog(() => primeEnclavaProviders(prime, logger()), logger(), "scheduled refresh");
    // An explicit operator refresh is the only phase that forces.
    await primeEnclavaProviders(prime, logger(), true);
    expect(primed).toEqual([
      { coordinate: COORDINATE, origin: ORIGIN, force: false },
      { coordinate: COORDINATE, origin: ORIGIN, force: false },
      { coordinate: COORDINATE, origin: ORIGIN, force: true },
    ]);
  });

  test("force is forwarded to the SDK primitive, and omitted means not forced", async () => {
    const seen: (boolean | undefined)[] = [];
    const prime = async (force?: boolean) => {
      seen.push(force);
      return new Map<string, PromiseSettledResult<void>>();
    };
    await primeEnclavaOrLog(() => primeEnclavaProviders(prime, logger()), logger(), "startup");
    await primeEnclavaOrLog(() => primeEnclavaProviders(prime, logger()), logger(), "scheduled refresh");
    await primeEnclavaProviders(prime, logger(), true);
    expect(seen).toEqual([false, false, true]);
  });
});
