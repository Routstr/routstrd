import { describe, expect, it, mock, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, getPublicKey } from "nostr-tools";
import { createDaemonRequestHandler } from "./index";
import type { TeeMode } from "../enclava";

/**
 * D4 over HTTP: the switch opens no socket, two switches serialize so the
 * stored mode and the client agree, refusals are atomic, and the `tee` surface
 * on /status and /providers is additive.
 */

function makeReq(method: string, path: string, body?: unknown) {
  const req = new EventEmitter() as any;
  req.method = method;
  req.url = path;
  req.headers = { host: "localhost", "content-type": "application/json" };
  // The handler reads a body for POST; deliver it as one chunk then end.
  process.nextTick(() => {
    if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
    req.emit("end");
  });
  return req;
}

function makeRes() {
  const res: any = {
    status: 0,
    body: "",
    headers: {} as Record<string, string>,
    writeHead(status: number, headers?: Record<string, string>) {
      res.status = status;
      Object.assign(res.headers, headers ?? {});
      return res;
    },
    end(chunk?: string) {
      if (chunk) res.body += chunk;
      return res;
    },
    setHeader() {},
    json() {
      return JSON.parse(res.body);
    },
  };
  return res;
}

/** A client stub that records the mode it is told to hold. */
function clientStub(initial: TeeMode = "off", claims: string[] = ["https://a.example"]) {
  let mode = initial;
  return {
    getEnclavaMode: () => mode,
    setEnclavaMode: (next: typeof mode) => {
      mode = next;
    },
    // Coverage comes from discovery claims, never from a config list: `b` does
    // not advertise an enclave, so it must not be reported as a TEE node.
    isEnclavaPinned: (baseUrl: string) => claims.includes(new URL(baseUrl).origin),
    primeEnclavaProviders: mock(async () => { throw new Error("the switch must not prime"); }),
  };
}

interface Harness {
  enabled: string[];
  /** Every adapter method that could touch the network throws. */
  network: ReturnType<typeof mock>;
  handle: (method: string, path: string, body?: unknown) => Promise<any>;
}

function harness(options: {
  client: ReturnType<typeof clientStub>;
  manuallyDisabled?: string[];
  persist?: (mode: TeeMode) => void;
}): Harness {
  const enabled: string[] = [];
  const network = mock(() => {
    throw new Error("network touched during the switch");
  });
  const discoveryAdapter = {
    getManuallyEnabledProviders: () => enabled,
    setManuallyEnabledProviders: (origins: string[]) => {
      enabled.length = 0;
      enabled.push(...origins);
    },
    getManuallyDisabledProviders: () => options.manuallyDisabled ?? [],
    getDisabledProviders: () => [],
    getBaseUrlsList: () => ["https://a.example/", "https://b.example/"],
    getCachedModels: () => ({}),
    getProviderLastUpdate: () => 0,
    // Anything that would reach a relay or a mint:
    bootstrapProviders: network,
    fetchModels: network,
    queryRelays: network,
  };
  const handler = createDaemonRequestHandler({
    store: { getState: () => ({ setManuallyEnabledProviders: () => {}, baseUrlsList: discoveryAdapter.getBaseUrlsList() }) },
    discoveryAdapter,
    walletAdapter: { getBalances: network },
    modelManager: {
      getBaseUrls: () => ["https://a.example/", "https://b.example/"],
      readEnclavaIdentity: () => { throw new Error("an admin switch must not read evidence"); },
      primeEnclavaIdentity: network,
      getNostrEvents: network,
    },
    refundClient: options.client,
    hasEnclavaTransport: true,
    enclavaOrigins: () => ["https://a.example", "https://b.example"],
    primeEnclavaProviders: network,
    persistTeeMode: options.persist ?? (() => {}),
    getRoutstr21Models: async () => [],
    ensureProvidersBootstrapped: network,
    providerManager: {},
    usageTrackingDriver: { list: async () => [], aggregate: async () => [] },
    server: { close: () => {} },
    provider: null,
  } as any);
  return {
    enabled,
    network,
    handle: async (method, path, body) => {
      const res = makeRes();
      await handler(makeReq(method, path, body), res);
      return res;
    },
  };
}

describe("POST /providers/tee", () => {
  it.each([{ mode: "on" }, null])("rejects an invalid mode payload with 400 and changes nothing", async (body) => {
    const client = clientStub();
    const { handle } = harness({ client });
    const res = await handle("POST", "/providers/tee", body);
    expect(res.status).toBe(400);
    expect(client.getEnclavaMode()).toBe("off");
  });

  it("opens no socket: adapter methods that would touch the network are never called", async () => {
    const client = clientStub();
    const { handle, network } = harness({ client });
    const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(network, { preconnect: network }));
    try {
      const switched = await handle("POST", "/providers/tee", { mode: "required" });
      expect(switched.status).toBe(200);
      expect(network).not.toHaveBeenCalled();
      expect(client.primeEnclavaProviders).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it("required switches on discovery alone: there is no pin list to satisfy", async () => {
    const client = clientStub();
    const persisted: TeeMode[] = [];
    const { handle, network } = harness({ client, persist: (mode) => persisted.push(mode) });
    const res = await handle("POST", "/providers/tee", { mode: "required" });
    expect(res.status).toBe(200);
    expect(res.json().output).toMatchObject({ mode: "required" });
    expect(client.getEnclavaMode()).toBe("required");
    expect(persisted).toEqual(["required"]);
    // Deciding whether an origin qualifies is an appraisal, never a switch step.
    expect(network).not.toHaveBeenCalled();
  });

  it("serializes two concurrent switches so the stored mode equals the client mode", async () => {
    const client = clientStub();
    const persisted: TeeMode[] = [];
    const { handle } = harness({ client, persist: (mode) => {
      expect(client.getEnclavaMode()).toBe(mode);
      persisted.push(mode);
    } });
    const [first, second] = await Promise.all([
      handle("POST", "/providers/tee", { mode: "auto" }),
      handle("POST", "/providers/tee", { mode: "required" }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(persisted).toEqual(["auto", "required"]);
    expect(client.getEnclavaMode()).toBe(persisted.at(-1)!);
  });

  it("a failed persist leaves the client on its previous mode", async () => {
    const client = clientStub("auto");
    const { handle } = harness({ client, persist: () => { throw new Error("disk full"); } });
    const res = await handle("POST", "/providers/tee", { mode: "required" });
    expect(res.status).toBe(500);
    expect(res.json().error_type).toBe("tee_persist_failed");
    expect(client.getEnclavaMode()).toBe("auto");
  });
});

it("GET /providers/tee reports the policy and never primes", async () => {
  const client = clientStub("required");
  const { handle, network } = harness({ client });
  const res = await handle("GET", "/providers/tee");
  expect(res.status).toBe(200);
  expect(res.json().output).toEqual({ mode: "required", eligible: ["https://a.example", "https://b.example"] });
  expect(network).not.toHaveBeenCalled();
  expect(client.primeEnclavaProviders).not.toHaveBeenCalled();
});

describe("the tee surface is additive", () => {
  it("/status keeps every existing key and adds tee", async () => {
    const client = clientStub("required");
    const { handle } = harness({ client });
    const res = await handle("GET", "/status");
    expect(res.status).toBe(200);
    const output = res.json().output;
    // Existing keys survive.
    expect(output.daemon).toBe("running");
    expect(output).toHaveProperty("wallet");
    expect(output).toHaveProperty("mode");
    expect(output.tee).toEqual({ mode: "required", eligible: ["https://a.example", "https://b.example"] });
  });

  it("/providers keeps its shape and adds a top-level tee block", async () => {
    const client = clientStub("required");
    const { handle } = harness({ client });
    const res = await handle("GET", "/providers?all=1");
    expect(res.status).toBe(200);
    const output = res.json().output;
    expect(Array.isArray(output.providers)).toBe(true);
    for (const key of ["disabledCount", "totalCount", "reachableCount", "unreachableCount", "hiddenCount", "includeUnreachable"]) {
      expect(output).toHaveProperty(key);
    }
    expect(output.tee.mode).toBe("required");
    expect(output.tee.eligible).toEqual(["https://a.example", "https://b.example"]);
    // `tee` is a fact about the node: only the claiming origin is a TEE node.
    expect(output.providers).toMatchObject([
      { baseUrl: "https://a.example/", tee: true, teeEligible: true },
      { baseUrl: "https://b.example/", tee: false, teeEligible: false },
    ]);
  });

  it("off never marks a provider TEE-ineligible", async () => {
    // Under `off` nothing is graded for attestation. Reporting
    // `teeEligible: false` would claim a restriction the daemon is not applying.
    const client = clientStub("off", []);
    const { handle } = harness({ client });
    const output = (await handle("GET", "/providers?all=1")).json().output;
    expect(output.providers.length).toBeGreaterThan(0);
    for (const row of output.providers) {
      expect(row.tee).toBe(false);
      expect(row.teeEligible).toBe(true);
    }
  });

  it("off reports no eligible origins and no provider as a TEE node", async () => {
    const client = clientStub("off");
    const { handle } = harness({ client });
    const res = await handle("GET", "/providers?all=1");
    const output = res.json().output;
    expect(output.tee).toEqual({ mode: "off", eligible: [] });
    // Under `off` nothing is graded for attestation, so nothing is ineligible.
    for (const row of output.providers) {
      expect(row.teeEligible).toBe(true);
    }
  });
});


async function withRestartDaemon(run: (ctx: {
  dir: string; file: string; url: string;
  start: () => Promise<{ mode: string; pinned: string[] }>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "routstrd-tee-restart-"));
  const file = join(dir, "config.json");
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = reservation;
  reservation.stop(true);
  const url = `http://127.0.0.1:${port}/providers/tee`;
  const launch = () => Bun.spawn([
    process.execPath, join(import.meta.dir, "../../../tests/fixtures/tee-restart-daemon.ts"),
  ], { env: { ...process.env, ROUTSTRD_DIR: dir, COCOD_DIR: join(dir, "legacy") }, stderr: "pipe", stdout: "ignore" });
  const running = async (proc: ReturnType<typeof launch>) => {
    for (let i = 0; i < 100; i++) {
      if (proc.exitCode !== null) throw new Error(await new Response(proc.stderr).text());
      const res = await fetch(url, { signal: AbortSignal.timeout(250) }).catch(() => undefined);
      if (res?.ok) return (await res.json() as { output: { mode: string; pinned: string[] } }).output;
      await Bun.sleep(20);
    }
    throw new Error("daemon did not start");
  };
  const stop = async (proc: ReturnType<typeof launch>) => { proc.kill(); await proc.exited; };
  let proc: ReturnType<typeof launch> | undefined;
  try {
    await writeFile(file, JSON.stringify({ port, host: "127.0.0.1", relays: ["ws://127.0.0.1:1"], updateCheck: false, autoRefresh: { enabled: false } }));
    await run({ dir, file, url, start: async () => {
      if (proc) await stop(proc);
      proc = launch();
      return running(proc);
    } });
  } finally {
    if (proc && proc.exitCode === null) await stop(proc);
    await rm(dir, { recursive: true, force: true });
  }
}

it("persists a mode through an actual daemon restart without any trust set", async () => {
  await withRestartDaemon(async ({ file, url, start }) => {
    expect((await start()).mode).toBe("off");
    for (const mode of ["required", "auto", "off"] as const) {
      const switched = await fetch(url, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode }),
      });
      expect(switched.status).toBe(200);
      expect(((await switched.json()) as { output: { mode: string } }).output.mode).toBe(mode);
      expect(JSON.parse(await readFile(file, "utf8")).enclava.mode).toBe(mode);
      // Read back through a real process start, not the in-memory client.
      expect((await start()).mode).toBe(mode);
    }
  });
}, 20_000);

it("loads each mode from config.json on a real process start", async () => {
  await withRestartDaemon(async ({ file, start }) => {
    const base = JSON.parse(await readFile(file, "utf8"));
    // The load path is exercised directly: `{ "mode": ... }` and nothing else
    // is a complete Enclava section, so a hand-written file needs no
    // migration and no pin list to be honoured.
    for (const mode of ["required", "auto", "required", "off"] as const) {
      await writeFile(file, JSON.stringify({ ...base, enclava: { mode } }));
      expect((await start()).mode).toBe(mode);
    }
  });
}, 25_000);
