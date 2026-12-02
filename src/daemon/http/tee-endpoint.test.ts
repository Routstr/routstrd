import { describe, expect, it, mock, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import type { EnclavaProviderPin } from "@routstr/sdk/bun";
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

const PIN_A: EnclavaProviderPin = {
  origin: "https://a.example", coordinate: `38421:${"aa".repeat(32)}:1`,
  releasePubkey: "aa".repeat(32), imageRepository: "ghcr.io/routstr/core",
  policy: JSON.stringify({ target: { image_digests: [`sha256:${"aa".repeat(32)}`] } }),
  appraiser: async () => { throw new Error("an admin switch must not appraise"); },
};

/** A client stub that records the mode it is told to hold. */
function clientStub(initial: "off" | "auto" | "required" | "exclude" = "off") {
  let mode = initial;
  return {
    getEnclavaMode: () => mode,
    setEnclavaMode: (next: typeof mode) => {
      mode = next;
    },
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
  pins?: EnclavaProviderPin[];
  manuallyDisabled?: string[];
  readIdentity?: (coordinate: string, origin: string) => unknown;
  persist?: () => void;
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
      readEnclavaIdentity: options.readIdentity ?? (() => { throw new Error("no stored evidence"); }),
      primeEnclavaIdentity: network,
      getNostrEvents: network,
    },
    refundClient: options.client,
    enclavaPins: options.pins ?? [],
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
  it("rejects an unknown mode with 400 and changes nothing", async () => {
    const client = clientStub();
    const { handle } = harness({ client });
    const res = await handle("POST", "/providers/tee", { mode: "on" });
    expect(res.status).toBe(400);
    expect(client.getEnclavaMode()).toBe("off");
  });

  it("opens no socket: adapter methods that would touch the network are never called", async () => {
    const client = clientStub();
    const { handle, network } = harness({ client, pins: [PIN_A] });
    const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(network, { preconnect: network }));
    try {
      const refused = await handle("POST", "/providers/tee", { mode: "required" });
      expect(refused.status).toBe(409);
      expect(refused.json()).toMatchObject({ error_type: "tee_identity_unverified", identities: [
        { origin: PIN_A.origin, code: "ENCLAVA_IDENTITY_UNAVAILABLE", reason: expect.any(String) },
      ] });
      const forced = await handle("POST", "/providers/tee", { mode: "required", force: true });
      expect(forced.status).toBe(200);
      expect(network).not.toHaveBeenCalled();
      expect(client.primeEnclavaProviders).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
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

it("GET /providers/tee reports stored evidence and never primes", async () => {
  const client = clientStub("required");
  const { handle, network } = harness({ client, pins: [PIN_A] });
  const res = await handle("GET", "/providers/tee");
  expect(res.status).toBe(200);
  expect(res.json().output).toMatchObject({
    mode: "required", pinned: [PIN_A.origin], eligible: [PIN_A.origin],
    identities: [{ ok: false, origin: PIN_A.origin, code: "ENCLAVA_IDENTITY_UNAVAILABLE" }],
  });
  expect(network).not.toHaveBeenCalled();
  expect(client.primeEnclavaProviders).not.toHaveBeenCalled();
});

describe("the tee surface is additive", () => {
  it("/status keeps every existing key and adds tee", async () => {
    const client = clientStub("required");
    const { handle } = harness({ client, pins: [PIN_A] });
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
    const client = clientStub("required");
    const { handle } = harness({ client, pins: [PIN_A] });
    const res = await handle("GET", "/providers?all=1");
    expect(res.status).toBe(200);
    const output = res.json().output;
    expect(Array.isArray(output.providers)).toBe(true);
    for (const key of ["disabledCount", "totalCount", "reachableCount", "unreachableCount", "hiddenCount", "includeUnreachable"]) {
      expect(output).toHaveProperty(key);
    }
    expect(output.tee.mode).toBe("required");
    expect(output.tee.eligible).toEqual([PIN_A.origin]);
    expect(output.providers).toMatchObject([
      { baseUrl: `${PIN_A.origin}/`, tee: true, teeEligible: true },
      { baseUrl: "https://b.example/", tee: false, teeEligible: false },
    ]);
  });
});
