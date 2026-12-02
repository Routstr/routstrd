import { describe, expect, it, vi } from "bun:test";
import { EventEmitter } from "node:events";
import { createDaemonRequestHandler } from "./index";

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
function clientStub(initial: "off" | "auto" | "required" | "exclude" = "off") {
  let mode = initial;
  return {
    getEnclavaMode: () => mode,
    setEnclavaMode: (next: typeof mode) => {
      mode = next;
    },
    primeEnclavaProviders: async () => new Map<string, PromiseSettledResult<void>>(),
  };
}

interface Harness {
  enabled: string[];
  /** Every adapter method that could touch the network throws. */
  discoveryAdapter: Record<string, unknown>;
  handle: (method: string, path: string, body?: unknown) => Promise<any>;
}

function harness(options: {
  client: ReturnType<typeof clientStub>;
  pins?: { origin: string; coordinate: string }[];
  manuallyDisabled?: string[];
  readIdentity?: (pin: { origin: string; coordinate: string }) => unknown;
  persist?: () => void;
}): Harness {
  const enabled: string[] = [];
  const network = () => {
    throw new Error("network touched during the switch");
  };
  const discoveryAdapter: Record<string, unknown> = {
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
    getBalances: network,
  };
  const handler = createDaemonRequestHandler({
    store: { getState: () => ({ setManuallyEnabledProviders: () => {}, baseUrlsList: [] }) },
    discoveryAdapter,
    walletAdapter: { getBalances: network },
    modelManager: {
      getBaseUrls: () => ["https://a.example/", "https://b.example/"],
      readEnclavaIdentity: options.readIdentity ?? (() => ({})),
    },
    refundClient: options.client,
    enclavaPins: options.pins ?? [],
    enclavaOrigins: () => ["https://a.example", "https://b.example"],
    primeEnclavaProviders: async () => {},
    persistTeeMode: options.persist ?? (() => {}),
    getRoutstr21Models: async () => [],
    ensureProvidersBootstrapped: async () => {},
    providerManager: {},
    usageTrackingDriver: { list: async () => [], aggregate: async () => [] },
    server: { close: () => {} },
    provider: null,
  } as any);
  return {
    enabled,
    discoveryAdapter,
    handle: async (method, path, body) => {
      const res = makeRes();
      await handler(makeReq(method, path, body), res);
      return res;
    },
  };
}

describe("POST /providers/tee", () => {
  it("rejects an unknown mode with 400 and changes nothing", async () => {
    const client = clientStub();
    const { handle } = harness({ client });
    const res = await handle("POST", "/providers/tee", { mode: "on" });
    expect(res.status).toBe(400);
    expect(client.getEnclavaMode()).toBe("off");
  });

  it("opens no socket: adapter methods that would touch the network are never called", async () => {
    const client = clientStub();
    const { handle, discoveryAdapter } = harness({ client, pins: [{ origin: "https://a.example", coordinate: `38421:${"aa".repeat(32)}:1` }] });
    const spies = ["bootstrapProviders", "fetchModels", "getBalances"].map((name) => vi.spyOn(discoveryAdapter as any, name));
    const res = await handle("POST", "/providers/tee", { mode: "required" });
    expect(res.status).toBe(200);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("serializes two concurrent switches so the stored mode equals the client mode", async () => {
    const client = clientStub();
    const { handle } = harness({ client });
    const [first, second] = await Promise.all([
      handle("POST", "/providers/tee", { mode: "auto" }),
      handle("POST", "/providers/tee", { mode: "off" }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    // Whichever ran last won, and both agree with the client.
    expect(client.getEnclavaMode()).toBe("off");
  });

  it("a refused required switch leaves the client on its previous mode", async () => {
    const client = clientStub("auto");
    const { handle } = harness({ client, pins: [] });
    const res = await handle("POST", "/providers/tee", { mode: "required" });
    expect(res.status).toBe(409);
    expect(res.json().error_type).toBe("tee_requires_trust");
    expect(client.getEnclavaMode()).toBe("auto");
  });
});

describe("the tee surface is additive", () => {
  it("/status keeps every existing key and adds tee", async () => {
    const client = clientStub("required");
    const { handle } = harness({ client, pins: [{ origin: "https://a.example", coordinate: `38421:${"aa".repeat(32)}:1` }] });
    const res = await handle("GET", "/status");
    expect(res.status).toBe(200);
    const output = res.json().output;
    // Existing keys survive.
    expect(output.daemon).toBe("running");
    expect(output).toHaveProperty("wallet");
    expect(output).toHaveProperty("mode");
    expect(output.tee).toEqual({ mode: "required", pinned: ["https://a.example"], eligible: ["https://a.example"] });
  });

  it("/providers keeps its shape and adds a top-level tee block", async () => {
    const client = clientStub("off");
    const { handle } = harness({ client });
    const res = await handle("GET", "/providers");
    expect(res.status).toBe(200);
    const output = res.json().output;
    expect(Array.isArray(output.providers)).toBe(true);
    for (const key of ["disabledCount", "totalCount", "reachableCount", "unreachableCount", "hiddenCount", "includeUnreachable"]) {
      expect(output).toHaveProperty(key);
    }
    expect(output.tee.mode).toBe("off");
    expect(output.tee.eligible).toEqual(["https://a.example", "https://b.example"]);
  });
});
