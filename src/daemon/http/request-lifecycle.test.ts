import { afterEach, describe, expect, it, vi } from "bun:test";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginRequestLifecycle,
  EnclavaNotEligibleError,
  EnclavaProviderPrewriteError,
  ProviderPrewriteError,
  ProviderTopUpUnresolvedError,
  type RouteRequestOptions,
  InsufficientBalanceError,
  RoutstrClient,
  type RequestLifecycleDriver,
} from "@routstr/sdk/bun";
import { createBunSqliteRequestLifecycleDriver } from "@routstr/sdk/bun";
import { createMemoryDriver, createMemoryUsageTrackingDriver, createSdkStore } from "@routstr/sdk/storage";
import { createDaemonRequestHandler } from "./index";
import type { EnclavaMode, EnclavaTransport } from "@routstr/sdk/bun";

// Routing policy belongs to the client, not caller-provided RouteRequestParams.
const hasRequestMode: "mode" extends keyof Parameters<RoutstrClient["routeRequest"]>[0] ? true : false = false;
expect(hasRequestMode).toBe(false);

const resources: Array<{ server: Server; dir: string }> = [];
afterEach(async () => {
  for (const { server, dir } of resources.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

/** A real in-memory SDK store, as the daemon's client hydrates from it. */
async function makeStore() {
  const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
  // As runDaemon does: hydrate before anyone writes, or the load overwrites it.
  await hydrate;
  store.getState().setClientIds([{ clientId: "alice", name: "Alice", apiKey: "sk-test-client", createdAt: 0 }]);
  return store;
}

async function fixture(overrides: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "routstrd-lifecycle-http-"));
  const driver = await createBunSqliteRequestLifecycleDriver({ dbPath: join(dir, "test.db") });
  await driver.migrate();
  const deps: Record<string, unknown> = {
    requestLifecycleDriver: driver,
    lifecycleOwnerInstanceId: "test-daemon",
    store: await makeStore(),
    usageTrackingDriver: createMemoryUsageTrackingDriver(),
    getRoutstr21Models: async () => [],
    walletAdapter: { getBalances: async () => ({}), getActiveMintUrl: () => undefined },
    ensureProvidersBootstrapped: async () => { throw new Error("Provider discovery unavailable"); },
    maxTokens: 1024,
    ...overrides,
  };
  // As in runDaemon: one client owns the usage driver, store and provider
  // manager (F2); the handler routes through it and no longer forwards those
  // per call. Tests that stub routeRequests still get the client's driver.
  deps.refundClient ??= new RoutstrClient(
    deps.walletAdapter as never,
    (deps.storageAdapter ?? { getApiKey: () => undefined, flush: async () => {} }) as never,
    (deps.discoveryAdapter ?? {}) as never,
    "min",
    "apikeys",
    {
      usageTrackingDriver: deps.usageTrackingDriver as never,
      providerManager: deps.providerManager as never,
      sdkStore: deps.store as never,
      ...(deps.enclava ? { enclava: deps.enclava as never } : {}),
    },
  );
  (deps.onClient as ((c: unknown) => void) | undefined)?.(deps.refundClient);
  const server = createServer(createDaemonRequestHandler(deps as any));

  resources.push({ server, dir });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  return { driver, server, base, refundClient: deps.refundClient, usage: deps.usageTrackingDriver, call: (path: string, init?: RequestInit) => fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init?.headers as Record<string, string>) } }) };
}

async function seed(driver: RequestLifecycleDriver, clientId: string, modelId: string, status: number) {
  const lifecycle = await beginRequestLifecycle({ driver, method: "POST", path: "/v1/chat/completions", clientId, modelId });
  await lifecycle.finish({ outcome: status === 200 ? "succeeded" : "failed", httpStatus: status });
  return lifecycle.requestId;
}

describe("inference ingress lifecycle", () => {
  it.each([
    ["Bearer", { authorization: "Bearer sk-test-client" }],
    ["x-api-key", { "x-api-key": "sk-test-client" }],
  ])("attributes malformed failures with %s before usage exists", async (_kind, headers) => {
    const { call, driver } = await fixture();
    const response = await call("/v1/chat/completions", { method: "POST", headers, body: "{broken" });
    expect(response.status).toBe(400);
    const id = response.headers.get("x-routstr-sdk-request-id");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    const trace = await driver.getTrace(id!);
    expect(trace?.request.clientId).toBe("alice");
    expect(trace?.request.outcome).toBe("failed");
    expect(trace?.request.httpStatus).toBe(400);
    expect(trace?.attempts).toEqual([]);
    expect(trace?.request.endedAt).toBeNumber();
  });

  it.each(["{}", "null", "[]", '"text"'])("finalizes missing model body %s with unknown attribution", async (body) => {
    const { call, driver } = await fixture();
    const response = await call("/v1/embeddings", { method: "POST", body });
    expect(response.status).toBe(400);
    const trace = await driver.getTrace(response.headers.get("x-routstr-sdk-request-id")!);
    expect(trace?.request.clientId).toBe("unknown");
    expect(trace?.request.outcome).toBe("failed");
    expect(trace?.request.httpStatus).toBe(400);
  });

  it("does not accept caller IDs as primary IDs or persist credentials/prompt in validation traces", async () => {
    const { call, driver } = await fixture();
    const response = await call("/v1/messages", {
      method: "POST", headers: { authorization: "Bearer sk-test-client", "x-request-id": "caller-id" },
      body: JSON.stringify({ messages: [{ content: "PRIVATE PROMPT" }] }),
    });
    const id = response.headers.get("x-routstr-sdk-request-id")!;
    expect(id).not.toBe("caller-id");
    const trace = await driver.getTrace(id);
    expect(trace?.request.callerRequestId).toBe("caller-id");
    expect(JSON.stringify(trace)).not.toContain("sk-test-client");
    expect(JSON.stringify(trace)).not.toContain("PRIVATE PROMPT");
  });

  it("finalizes local preparation failure and retains canonical requested model", async () => {
    const { call, driver } = await fixture();
    const response = await call("/v1/chat/completions", {
      method: "POST", headers: { "x-api-key": "sk-test-client" }, body: JSON.stringify({ model: "deepseek-v4.1-flash" }),
    });
    expect(response.status).toBe(500);
    const body = (await response.json()) as any;
    // The fixture's bootstrap error text must not reach the caller.
    expect(JSON.stringify(body)).not.toContain("Provider discovery unavailable");
    expect(body.error_type).toBe("local_preparation_failed");
    expect(body.error).toBe("Local inference preparation failed.");
    const trace = await driver.getTrace(response.headers.get("x-routstr-sdk-request-id")!);
    expect(trace?.request.clientId).toBe("alice");
    expect(trace?.request.requestedModelId).toBe("deepseek-v4.1-flash");
    expect(trace?.request.outcome).toBe("failed");
    expect(trace?.attempts).toEqual([]);
  });

  it("sanitizes an unclassified provider failure into a retryable 502", async () => {
    // Exactly what Bun's fetch throws when a provider resets the socket. Before
    // this mapping it reached the client as `500 {"error":"ECONNRESET: …"}` —
    // internal runtime text, an HTTP status that says "caller bug", and no way
    // to correlate it with the daemon log.
    const rawTransportError =
      "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
    const { call } = await fixture({
      ensureProvidersBootstrapped: async () => {},
      routeRequests: async () => {
        throw new Error(rawTransportError);
      },
    });
    const response = await call("/v1/chat/completions", {
      method: "POST",
      headers: { "x-api-key": "sk-test-client" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [] }),
    });

    expect(response.status).toBe(502);
    const text = await response.text();
    expect(text).not.toContain("ECONNRESET");
    expect(text).not.toContain("socket connection");
    expect(JSON.parse(text)).toEqual({
      error: "Upstream provider request failed.",
      error_type: "upstream_unavailable",
      request_id: response.headers.get("x-routstr-sdk-request-id"),
    });
  });

  const plain = "https://plain.example/";
  it.each([false, true])("maps typed ineligibility with attemptStarted=%s", async (attemptStarted) => {
    const { call } = await fixture({
      ensureProvidersBootstrapped: async () => {},
      routeRequests: async ({ lifecycle }: RouteRequestOptions) => {
        if (attemptStarted) await lifecycle!.beginAttempt({ baseUrl: "https://claiming.example/" });
        throw new EnclavaNotEligibleError("required", "no-enclave-claim", plain);
      },
    });
    const response = await call("/v1/chat/completions", { method: "POST", body: '{"model":"model"}' });
    expect(response.status).toBe(attemptStarted ? 500 : 409);
    const body = await response.json();
    if (attemptStarted) {
      expect(body).toMatchObject({ error_type: "internal_not_eligible" });
      expect(body).not.toHaveProperty("baseUrl");
    } else {
      expect(body).toMatchObject({ error_type: "tee_not_eligible", mode: "required", reason: "no-enclave-claim", baseUrl: plain });
    }
  });

  it.each([
    [new EnclavaProviderPrewriteError("ENCLAVA_CHANNEL_UNVERIFIED", "internal details"), 502, "tee_appraisal_failed"],
    [new ProviderPrewriteError("not an appraisal error"), 502, "upstream_unavailable"],
    [new ProviderTopUpUnresolvedError(plain), 409, "provider_topup_unresolved"],
  ] as const)("maps %s without conflating transport, appraisal and funding failures", async (error, status, errorType) => {
    const { call } = await fixture({
      ensureProvidersBootstrapped: async () => {},
      routeRequests: async () => { throw error; },
    });
    const response = await call("/v1/chat/completions", { method: "POST", body: '{"model":"model"}' });
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body).toMatchObject({ error_type: errorType });
    if (errorType === "tee_appraisal_failed") {
      expect(body).toMatchObject({ code: "ENCLAVA_CHANNEL_UNVERIFIED", error: expect.stringContaining("this request sent nothing") });
      expect(JSON.stringify(body)).not.toMatch(/payment|internal details/i);
    }
  });

  it("maps an unconfirmed TEE identity to a retryable 503, not an appraisal failure", async () => {
    // The code arrives with the SDK version that distinguishes "the relays did
    // not answer" from "the node withdrew"; the daemon compiles against the
    // older union until that pin moves.
    const error = new EnclavaProviderPrewriteError("ENCLAVA_IDENTITY_UNCONFIRMED" as never, "internal details");
    const { call } = await fixture({
      ensureProvidersBootstrapped: async () => {},
      routeRequests: async () => { throw error; },
    });
    const response = await call("/v1/chat/completions", { method: "POST", body: '{"model":"model"}' });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    const body = await response.json();
    expect(body).toMatchObject({
      error_type: "tee_identity_unconfirmed",
      code: "ENCLAVA_IDENTITY_UNCONFIRMED",
      retryable: true,
      error: expect.stringContaining("could not be re-confirmed"),
    });
    expect(JSON.stringify(body)).not.toMatch(/internal details/);
  });

  it("logs the wrapped reason, not only the generic refusal", async () => {
    const { logger } = await import("../../utils/logger");
    const lines: string[] = [];
    const spy = vi.spyOn(logger, "error").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    const cause = Object.assign(new Error("Enclava provider listing could not be re-confirmed at the relays for https://node.example"), {
      name: "EnclavaIdentityError", code: "ENCLAVA_IDENTITY_UNCONFIRMED",
    });
    const error = new EnclavaProviderPrewriteError(
      "ENCLAVA_IDENTITY_UNCONFIRMED" as never, "Enclava identity is not ready for https://node.example", cause,
    );
    try {
      const { call } = await fixture({
        ensureProvidersBootstrapped: async () => {},
        routeRequests: async () => { throw error; },
      });
      await (await call("/v1/chat/completions", { method: "POST", body: '{"model":"model"}' })).text();
    } finally {
      spy.mockRestore();
    }
    const logged = lines.join("\n");
    expect(logged).toContain("Enclava identity is not ready for https://node.example");
    expect(logged).toContain("because: EnclavaIdentityError [ENCLAVA_IDENTITY_UNCONFIRMED]: Enclava provider listing could not be re-confirmed");
  });

  it("keeps a typed insufficient-balance failure actionable (402 + message)", async () => {
    const { call } = await fixture({
      ensureProvidersBootstrapped: async () => {},
      routeRequests: async () => {
        throw new InsufficientBalanceError(12, 3, 3, "https://mint.example");
      },
    });
    const response = await call("/v1/chat/completions", {
      method: "POST",
      headers: { "x-api-key": "sk-test-client" },
      body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [] }),
    });

    // Money is actionable, so it keeps its own contract: the sanitized generic
    // envelope above must not swallow it.
    expect(response.status).toBe(402);
    const body = (await response.json()) as any;
    expect(body.error_type).toBe("insufficient_balance");
    expect(body.required).toBe(12);
    expect(body.available).toBe(3);
    expect(body.maxMintBalance).toBe(3);
    expect(body.maxMintUrl).toBe("https://mint.example");
  });

  it("marks client disconnect during local preparation as aborted", async () => {
    let entered!: () => void;
    const enteredPreparation = new Promise<void>((resolve) => { entered = resolve; });
    const preparationReleased = new Promise<never>(() => {});
    const { base, driver, server } = await fixture({ ensureProvidersBootstrapped: async () => {
      entered();
      await preparationReleased;
    } });
    const serverClosed = new Promise<void>((resolve) => server.once("request", (_req, res) => res.once("close", resolve)));
    const request = httpRequest(`${base}/v1/chat/completions`, { method: "POST", headers: { "x-api-key": "sk-test-client", "content-type": "application/json" } });
    request.on("error", () => {});
    request.end(JSON.stringify({ model: "deepseek-v4.1-flash" }));
    await enteredPreparation;
    request.destroy();
    // Wait for the server to observe socket close before allowing preparation to fail.
    await serverClosed;
    let outcome: string | undefined;
    for (let i = 0; i < 100; i++) {
      outcome = (await driver.list())[0]?.outcome;
      if (outcome === "aborted") break;
      await Bun.sleep(5);
    }
    expect(outcome).toBe("aborted");
    const row = (await driver.list())[0]!;
    expect(row.clientId).toBe("alice");
    expect(row.endedAt).toBeNumber();
  });

  it("never creates rows for health, models, wallet or rejected admin calls", async () => {
    const { call, driver } = await fixture();
    for (const path of ["/health", "/models", "/wallet/balance", "/clients"]) {
      const response = await call(path);
      await response.text();
      expect(response.headers.get("x-routstr-sdk-request-id")).toBeNull();
    }
    for (const path of ["/balance", "/discovery", "/admin"]) {
      const response = await call(path, { method: "POST", body: "{}" });
      await response.text();
      expect(response.headers.get("x-routstr-sdk-request-id")).toBeNull();
    }
    const admin = await call("/clients/delete", { method: "POST", body: "{}" });
    expect(admin.status).toBe(400);
    expect(admin.headers.get("x-routstr-sdk-request-id")).toBeNull();
    expect(await driver.list()).toEqual([]);
  });
});

describe("lifecycle query endpoints", () => {
  it("lists with client/model/outcome filters and returns full detail and 404", async () => {
    const { call, driver } = await fixture();
    const alice = await seed(driver, "alice", "deepseek-v4.1-flash", 400);
    await seed(driver, "bob", "other-model", 200);
    const response = await call("/requests?clientId=alice&modelId=deepseek-v4.1-flash&outcome=failed&limit=1");
    expect(response.status).toBe(200);
    const list = await response.json() as any;
    expect(list.output.map((entry: any) => entry.requestId)).toEqual([alice]);
    const detail = await (await call(`/requests/${alice}`)).json() as any;
    expect(detail.request.requestId).toBe(alice);
    expect(detail.attempts).toEqual([]);
    expect(Array.isArray(detail.events)).toBe(true);
    const sequences = detail.events.map((event: any) => event.sequence);
    expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
    expect((await call("/requests/not-found")).status).toBe(404);
    expect((await call("/requests?outcome=invalid")).status).toBe(400);
    expect((await call("/requests?after=not-a-time")).status).toBe(400);
  });

  it("applies before/after bounds", async () => {
    const { call, driver } = await fixture();
    const id = await seed(driver, "alice", "model", 400);
    const trace = await driver.getTrace(id);
    const timestamp = trace!.request.startedAt;
    expect((await (await call(`/requests?after=${timestamp - 1}&before=${timestamp + 1}`)).json() as any).output).toHaveLength(1);
    expect((await (await call(`/requests?after=${timestamp + 1}`)).json() as any).output).toEqual([]);
  });
});

/** Uses the real SDK resolver/client/transport; adapters supply local state only. */
async function routedFixture(
  mode: "success" | "passthrough" | "stream",
  extra: {
    enclava?: (node: string) => { mode: EnclavaMode; transport: EnclavaTransport };
    routeRequests?: NonNullable<Parameters<typeof createDaemonRequestHandler>[0]["routeRequests"]>;
  } = {},
) {
  const usage = createMemoryUsageTrackingDriver();
  const upstreamBodies: string[] = [];
  const upstreamRequests: string[] = [];
  const upstream = createServer(async (req, res) => {
    upstreamRequests.push(`${req.method} ${req.url}`);
    if (req.url === "/v1/wallet/info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ balance: 100000, reserved: 0, api_key: "sk-node-key" }));
      return;
    }
    if (req.url === "/v1/wallet/refund") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "paid", refund_id: "test-refund", recipient: "test-wallet", msats: "100000" }));
      return;
    }
    req.setEncoding("utf8");
    let body = "";
    for await (const chunk of req) body += chunk;
    upstreamBodies.push(body);
    res.setHeader("x-routstr-request-id", "node-attempt-id");
    if (mode === "stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"id":"gen-stream","choices":[{"delta":{"content":"hello"}}]}\n\n');
    } else if (mode === "passthrough") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "invalid_request_error", code: "invalid_parameter", message: "Invalid parameter" } }));
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "gen-node-response", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const node = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/`;
  const model = { id: "model", name: "model", pricing: { prompt: "0", completion: "0" } };
  const discoveryAdapter = {
    getCachedMints: () => ({ [node]: ["https://mint.example"] }),
    getDisabledProviders: () => [], getModelIdMappings: () => ({}),
  };
  const storageAdapter = {
    getApiKey: () => ({ key: "sk-node-key", balance: 100, reserved: 0 }),
    getCachedReceiveTokens: () => [], removeApiKey() {},
    getApiKeyDistribution: () => [{ baseUrl: node, amount: 100, reserved: 0 }],
    flush: async () => {}, updateApiKeyBalance() {}, touchApiKeyLastUsed() {},
  };
  const providerManager = {
    getModelForProvider: async () => model, getRequiredSatsForModel: () => 1,
    recordSuccess() {}, markFailed() {},
    getFailedProviders: () => new Set(),
  };
  const store = await makeStore();
  store.getState().setApiKeys([{ baseUrl: node, key: "sk-node-key", balance: 100, reserved: 0 }]);
  const daemon = await fixture({
    store,
    usageTrackingDriver: usage,
    provider: node, mode: "apikeys", ensureProvidersBootstrapped: async () => {},
    modelManager: { getBaseUrls: () => [node], getAllCachedModels: () => ({ [node]: [model] }) },
    discoveryAdapter, storageAdapter, providerManager,
    walletAdapter: { getBalances: async () => ({ "https://mint.example": 100 }), getActiveMintUrl: () => "https://mint.example" },
    ...(extra.routeRequests ? { routeRequests: extra.routeRequests } : {}),
    ...(extra.enclava ? { enclava: extra.enclava(node) } : {}),
  });
  return { ...daemon, node, usage, upstreamBodies, upstreamRequests, closeUpstream: async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  } };
}

async function awaitTerminal(driver: RequestLifecycleDriver, id: string) {
  for (let i = 0; i < 200; i++) {
    const trace = await driver.getTrace(id);
    if (trace && trace.request.outcome !== "in_progress") return trace;
    await Bun.sleep(5);
  }
  return driver.getTrace(id);
}

describe("real SDK routed responses", () => {
  it.each(["success", "passthrough"] as const)("preserves node header beside full SDK header on %s", async (mode) => {
    const { call, driver, closeUpstream } = await routedFixture(mode);
    try {
      const response = await call("/v1/chat/completions", {
        method: "POST", headers: { "x-api-key": "sk-test-client" },
        body: JSON.stringify({ model: "model", messages: [] }),
      });
      const body = await response.json() as any;
      expect(response.status).toBe(mode === "success" ? 200 : 400);
      expect(response.headers.get("x-routstr-request-id")).toBe("node-attempt-id");
      const id = response.headers.get("x-routstr-sdk-request-id")!;
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(id).not.toBe("node-attempt-id");
      const trace = await awaitTerminal(driver, id);
      expect(trace?.request.clientId).toBe("alice");
      expect(trace?.request.outcome).toBe(mode === "success" ? "succeeded" : "failed");
      expect(trace?.attempts.map((a) => [a.ordinal, a.httpStatus, a.nodeRequestId])).toEqual([[1, mode === "success" ? 200 : 400, "node-attempt-id"]]);
      if (mode === "success") expect(body.id).toBe("gen-node-response");
      else expect(body.error).toBeDefined();
    } finally { await closeUpstream(); }
  });

  it("forwards identical Responses input when HTTP chunks split UTF-8 characters", async () => {
    const { base, call, upstreamBodies, closeUpstream } = await routedFixture("success");
    const headers = { "x-api-key": "sk-test-client", "content-type": "application/json" };
    const payload = {
      model: "model",
      input: [{ role: "user", content: "│ table ─┼─ │ café 🚀" }],
      prompt_cache_key: "caller-cache-key",
    };
    const body = JSON.stringify(payload);
    const bytes = Buffer.from(body);
    const boxDrawing = bytes.indexOf(Buffer.from("─"));
    const emoji = bytes.indexOf(Buffer.from("🚀"));
    try {
      const response = await call("/v1/responses", { method: "POST", headers, body });
      expect(response.status).toBe(200);
      await response.text();

      const status = await new Promise<number | undefined>((resolve, reject) => {
        const request = httpRequest(`${base}/v1/responses`, {
          method: "POST", headers: { ...headers, "transfer-encoding": "chunked" },
        }, (response) => {
          response.on("error", reject);
          response.on("end", () => resolve(response.statusCode));
          response.resume();
        });
        request.on("error", reject);
        // Split the three-byte glyph after its first byte and the four-byte emoji in half.
        request.write(bytes.subarray(0, boxDrawing + 1));
        request.write(bytes.subarray(boxDrawing + 1, emoji + 2));
        request.end(bytes.subarray(emoji + 2));
      });
      expect(status).toBe(200);
      expect(upstreamBodies).toHaveLength(2);
      expect(JSON.parse(upstreamBodies[0]!)).toMatchObject(payload);
      expect(upstreamBodies[1]).toBe(upstreamBodies[0]);
    } finally { await closeUpstream(); }
  });

  it("preserves the upstream cache key and omits the stored session ID from GET /usage", async () => {
    const { call, driver, usage, upstreamBodies, closeUpstream } = await routedFixture("success");
    try {
      const headers = {
        "x-opencode-session": "local-session",
        "x-client-request-id": "per-request-id",
        "x-api-key": "sk-test-client",
      };
      const response = await call("/v1/chat/completions", {
        method: "POST", headers,
        body: JSON.stringify({
          model: "model", messages: [], prompt_cache_key: "caller-cache-key",
          metadata: { sessionId: "caller-metadata-session", purpose: "test" },
        }),
      });
      expect(response.status).toBe(200);
      await response.json();
      const requestId = response.headers.get("x-routstr-sdk-request-id")!;
      expect((await awaitTerminal(driver, requestId))?.request.outcome).toBe("succeeded");

      expect(upstreamBodies).toHaveLength(1);
      const upstreamBody = JSON.parse(upstreamBodies[0]!);
      expect(upstreamBody.prompt_cache_key).toBe("caller-cache-key");
      expect(upstreamBody.metadata).toEqual({ sessionId: "caller-metadata-session", purpose: "test" });

      // Non-streaming lifecycle completion does not wait for SDK accounting.
      let rows = await usage.list();
      for (let i = 0; rows.length === 0 && i < 200; i++) {
        await Bun.sleep(5);
        rows = await usage.list();
      }
      expect(rows).toHaveLength(1);
      expect(rows[0]?.sessionId).toBe("local-session");
      const usageResponse = await call("/usage");
      expect(usageResponse.status).toBe(200);
      const { output } = await usageResponse.json() as { output: Array<Record<string, unknown>> };
      expect(output).toHaveLength(1);
      expect(output[0]?.requestId).toBe(requestId);
      expect(output[0]).not.toHaveProperty("sessionId");
    } finally { await closeUpstream(); }
  });

  it("aborts the SDK lifecycle when the downstream disconnects after SSE headers", async () => {
    const { base, driver, closeUpstream } = await routedFixture("stream");
    try {
      const id = await new Promise<string>((resolve, reject) => {
        const request = httpRequest(`${base}/v1/chat/completions`, { method: "POST", headers: { "x-api-key": "sk-test-client", "content-type": "application/json" } }, (response) => {
          expect(response.statusCode).toBe(200);
          expect(response.headers["x-routstr-request-id"]).toBe("node-attempt-id");
          response.once("data", () => {
            resolve(response.headers["x-routstr-sdk-request-id"] as string);
            response.destroy(); request.destroy();
          });
          response.on("error", () => {});
        });
        request.on("error", reject);
        request.end(JSON.stringify({ model: "model", messages: [], stream: true }));
      });
      const trace = await awaitTerminal(driver, id);
      expect(trace?.request.outcome).toBe("aborted");
      expect(trace?.request.clientId).toBe("alice");
      expect(trace?.attempts).toHaveLength(1);
      expect(trace?.attempts[0]?.httpStatus).toBe(200);
      expect(trace?.events.filter((event) => event.type === "request_finished")).toHaveLength(1);
    } finally { await closeUpstream(); }
  });
});

it.each(["/v1/chat/completions", "/v1/responses", "/v1/messages"])("reads session identity without altering router inputs on %s", async (path) => {
  const usage = createMemoryUsageTrackingDriver();
  const client: { current?: unknown } = {};
  const { call } = await fixture({
    usageTrackingDriver: usage,
    ensureProvidersBootstrapped: async () => {},
    onClient: (c: unknown) => { client.current = c; },
    routeRequests: async (options: any) => {
      for (const name of ["x-session-id", "session-id", "session_id", "x-client-request-id", "x-session-affinity", "x-opencode-session"]) {
        expect(options.headers[name]).toBe(name === "x-session-id" ? "local-session" : "alias");
      }
      expect(options.headers["x-unrelated"]).toBe("preserved");
      expect(options.requestBody.prompt_cache_key).toBe("body-cache");
      expect(options.requestBody.session_id).toBe("body-session");
      expect(options.requestBody.metadata).toEqual({ sessionId: "metadata-session", purpose: "test" });
      // The daemon's contract: the session label travels on the call, for the
      // SDK client to stamp onto its own usage rows (the wrapper is gone).
      expect(options.sessionId).toBe("local-session");
      expect(options.client).toBe(client.current);
      // And the per-call copies that used to shadow the client's are gone.
      expect(options.usageTrackingDriver).toBeUndefined();
      expect(options.providerManager).toBeUndefined();
      expect(options.sdkStore).toBeUndefined();
      return new Response(JSON.stringify({ id: "response" }), { headers: { "content-type": "application/json" } });
    },
  });
  const response = await call(path, { method: "POST", headers: { "x-session-id": "local-session", "session-id": "alias", session_id: "alias", "x-client-request-id": "alias", "x-session-affinity": "alias", "x-opencode-session": "alias", "x-unrelated": "preserved" }, body: JSON.stringify({ model: "test", messages: [], session_id: "body-session", prompt_cache_key: "body-cache", metadata: { sessionId: "metadata-session", purpose: "test" } }) });
  expect(response.status).toBe(200);
});

function stubTransport(pin: string, fetch: EnclavaTransport["fetch"]): EnclavaTransport {
  return {
    pinnedOrigins: () => [pin],
    isPinned: (base) => new URL(base).origin === pin,
    fetch,
    assertReady: async () => { throw new Error("no appraisal expected"); },
    prime: async () => new Map(),
  };
}

describe("one client carries identity and routing (D3)", () => {
  const chatBody = JSON.stringify({ model: "model", messages: [{ role: "user", content: "hi" }] });
  /** The SDK records usage after the response is handed out; poll like the cache-key test does. */
  async function awaitRows(driver: ReturnType<typeof createMemoryUsageTrackingDriver>, count: number) {
    let rows = await driver.list();
    for (let i = 0; rows.length < count && i < 200; i++) {
      await Bun.sleep(5);
      rows = await driver.list();
    }
    return rows;
  }

  it("keeps two concurrent sessions in distinct usage rows, sessionId buckets and SDK log prefixes", async () => {
    const { logger } = await import("../../utils/logger");
    const lines: string[][] = [];
    const spy = vi.spyOn(logger, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String)); });
    const { call, usage, closeUpstream } = await routedFixture("success");
    try {
      const sessions = ["session-a", "session-b"];
      const ids = await Promise.all(sessions.map(async (sessionId) => {
        const result = await call("/v1/chat/completions", { method: "POST", headers: { "x-session-id": sessionId }, body: chatBody });
        expect(result.status).toBe(200);
        await result.text();
        return result.headers.get("x-routstr-sdk-request-id")!;
      }));
      expect(new Set(ids).size).toBe(2);
      const rows = await awaitRows(usage, 2);
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => [row.sessionId, row.requestId]).sort()).toEqual(sessions.map((session, i) => [session, ids[i]]));
      const buckets = await usage.aggregate({ groupBy: "sessionId" });
      expect(buckets.map((row) => [row.group, row.requests]).sort()).toEqual(sessions.map((session) => [session, 1]));
      // This message is emitted inside RoutstrClient, not by the HTTP handler.
      const attempts = lines.filter(([, message]) => message?.startsWith("Attempting provider"));
      expect(attempts.map(([prefix]) => prefix).sort()).toEqual(ids.map((id) => `[req:${id}]`).sort());
    } finally {
      spy.mockRestore();
      await closeUpstream();
    }
  });

  it("off with a pinned origin routes over plain HTTP and never calls transport.fetch", async () => {
    const fetch = vi.fn(() => { throw new Error("transport must not be used in off mode"); });
    const { call, node, refundClient, usage, closeUpstream } = await routedFixture("success", {
      enclava: (base) => ({ mode: "off", transport: stubTransport(new URL(base).origin, fetch) }),
    });
    try {
      expect((refundClient as RoutstrClient).isEnclavaPinned(node)).toBe(true);
      const response = await call("/v1/chat/completions", { method: "POST", body: chatBody });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: "gen-node-response" });
      expect(await awaitRows(usage, 1)).toHaveLength(1);
      expect(fetch).not.toHaveBeenCalled();
    } finally { await closeUpstream(); }
  });

  it("checks cold required readiness before sending a request to a claiming origin", async () => {
    const assertReady = vi.fn(async () => { throw new ProviderPrewriteError("identity not ready"); });
    const prime = vi.fn(async () => new Map());
    const fetch = vi.fn(() => { throw new Error("must not dispatch without readiness"); });
    const { call, node, upstreamRequests, closeUpstream } = await routedFixture("success", {
      enclava: (base) => ({ mode: "required", transport: {
        ...stubTransport(new URL(base).origin, fetch), assertReady, prime,
      } }),
    });
    try {
      expect(assertReady).not.toHaveBeenCalled();
      const response = await call("/v1/chat/completions", { method: "POST", headers: { "x-routstr-provider": node }, body: chatBody });
      expect(response.ok).toBe(false);
      expect(assertReady).toHaveBeenCalled();
      expect(prime).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(upstreamRequests).toEqual([]);
    } finally { await closeUpstream(); }
  });

  it("retains a proof timeout through SDK routing, lifecycle redaction and the HTTP response", async () => {
    const { call, driver, node, upstreamRequests, closeUpstream } = await routedFixture("success", {
      enclava: (base) => ({ mode: "required", transport: {
        ...stubTransport(new URL(base).origin, () => async () => {
          throw new EnclavaProviderPrewriteError("ENCLAVA_PROOF_TIMEOUT", "internal details");
        }),
        assertReady: async () => {},
      } }),
    });
    try {
      const response = await call("/v1/chat/completions", { method: "POST", headers: { "x-routstr-provider": node }, body: chatBody });
      expect(response.status).toBe(502);
      const body = await response.json();
      expect(body).toMatchObject({ error_type: "tee_proof_failed", code: "ENCLAVA_PROOF_TIMEOUT" });
      const trace = await driver.getTrace(response.headers.get("x-routstr-sdk-request-id")!);
      expect(trace?.attempts[0]).toMatchObject({ failurePhase: "attestation", errorCode: "ENCLAVA_PROOF_TIMEOUT" });
      expect(JSON.stringify({ body, trace })).not.toContain("internal details");
      expect(upstreamRequests).toEqual([]);
    } finally { await closeUpstream(); }
  });

  it("refuses a forced unpinned provider with 409 before any upstream fetch", async () => {
    const fetch = vi.fn(() => { throw new Error("no provider fetch expected"); });
    const { call, driver, node, upstreamRequests, closeUpstream } = await routedFixture("success", {
      enclava: () => ({ mode: "required", transport: stubTransport("https://pin.example", fetch) }),
    });
    try {
      const response = await call("/v1/chat/completions", { method: "POST", headers: { "x-routstr-provider": node }, body: chatBody });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error_type: "tee_not_eligible", mode: "required", reason: "no-enclave-claim", baseUrl: node });
      expect((await driver.getTrace(response.headers.get("x-routstr-sdk-request-id")!))?.attempts).toEqual([]);
      expect(upstreamRequests).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
    } finally { await closeUpstream(); }
  });

  it("required governs routing, not payments: a refund at an unpinned provider still goes over unattested HTTP", async () => {
    const fetch = vi.fn((): ReturnType<EnclavaTransport["fetch"]> => (url, init) => globalThis.fetch(url, init));
    const { call, node, upstreamRequests, closeUpstream } = await routedFixture("success", {
      enclava: () => ({ mode: "required", transport: stubTransport("https://pin.example", fetch) }),
    });
    try {
      const response = await call("/refund", { method: "POST", body: '{"mintUrl":"https://mint.example"}' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ output: { results: [{ baseUrl: node, success: true }] } });
      expect(upstreamRequests).toContain("POST /v1/wallet/refund");
      expect(fetch).toHaveBeenCalledWith(new URL(node).origin, "required");
    } finally { await closeUpstream(); }
  });

  it("the handler forwards the daemon's client and none of the per-call copies (F2)", async () => {
    let seen: Record<string, unknown> | undefined;
    const { call, refundClient } = await routedFixture("success", {
      routeRequests: (async (options: any) => {
        seen = options;
        return new Response(JSON.stringify({ id: "stub" }), { headers: { "content-type": "application/json" } });
      }) as never,
    });
    expect((await call("/v1/chat/completions", { method: "POST", headers: { "x-api-key": "sk-test-client" }, body: chatBody })).status).toBe(200);
    // The very instance the daemon constructed, carrying its own usage driver,
    // store and provider manager; the SDK ignores per-call copies once a
    // client is supplied, so none may ride along.
    expect(seen!.client).toBe(refundClient);
    for (const shadow of ["usageTrackingDriver", "sdkStore", "providerManager", "requestResponseLogSink", "mode"]) {
      expect(seen![shadow]).toBeUndefined();
    }
  });

  it("with the real SDK, usage rows land in the client's driver (F2 end to end)", async () => {
    const { call, usage } = await routedFixture("success");
    expect((await call("/v1/chat/completions", { method: "POST", headers: { "x-api-key": "sk-test-client" }, body: chatBody })).status).toBe(200);
    const rows = await awaitRows(usage, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.modelId).toBe("model");
  });
});
