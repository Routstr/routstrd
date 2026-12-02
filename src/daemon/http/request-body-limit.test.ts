import { afterEach, describe, expect, it } from "bun:test";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBunSqliteRequestLifecycleDriver } from "@routstr/sdk/bun";
import { createMemoryUsageTrackingDriver } from "@routstr/sdk/storage";
import { createDaemonRequestHandler } from "./index";
import { parseMaxRequestBytes, resolveMaxRequestBytes } from "./request-body-limit";
import { DEFAULT_MAX_REQUEST_BYTES } from "../../utils/config";
import { parseCoreError } from "@routstr/sdk/bun";

const CAP = 1024;
const resources: Array<{ server: Server; dir: string }> = [];
afterEach(async () => {
  for (const { server, dir } of resources.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

async function fixture(overrides: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "routstrd-body-limit-"));
  const driver = await createBunSqliteRequestLifecycleDriver({ dbPath: join(dir, "test.db") });
  await driver.migrate();
  const routed: unknown[] = [];
  const server = createServer(createDaemonRequestHandler({
    requestLifecycleDriver: driver,
    lifecycleOwnerInstanceId: "test-daemon",
    store: { getState: () => ({ clientIds: [{ clientId: "alice", name: "Alice", apiKey: "sk-test-client" }] }) },
    usageTrackingDriver: createMemoryUsageTrackingDriver(),
    getRoutstr21Models: async () => [],
    walletAdapter: { getBalances: async () => ({}), getActiveMintUrl: () => undefined },
    ensureProvidersBootstrapped: async () => {},
    routeRequests: async (args: any) => {
      routed.push(args);
      const response: any = new Response(JSON.stringify({ id: "chatcmpl-test" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      // The real SDK hands back a response whose finalize() settles the
      // lifecycle row; the stub must too, or a routed request would look
      // in_progress forever and the assertion would pass for the wrong reason.
      response.finalize = () => args.lifecycle.finish({ outcome: "succeeded", httpStatus: 200 });
      return response;
    },
    maxTokens: 1024,
    maxRequestBytes: CAP,
    ...overrides,
  } as any));
  resources.push({ server, dir });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  return {
    driver,
    routed,
    base,
    call: (path: string, init?: RequestInit) =>
      fetch(`${base}${path}`, {
        ...init,
        headers: { "content-type": "application/json", ...(init?.headers as Record<string, string>) },
      }),
  };
}

/** A JSON chat body of roughly `bytes` characters, routed only if it is accepted. */
const bodyOf = (bytes: number) =>
  JSON.stringify({
    model: "deepseek-v4.1-flash",
    messages: [{ role: "user", content: "x".repeat(Math.max(0, bytes - 80)) }],
  });

describe("ingress request-body size limit", () => {
  it("answers 413 for a declared body over the cap and never routes or records it", async () => {
    const { call, driver, routed } = await fixture();
    const body = bodyOf(CAP * 4);
    const response = await call("/v1/chat/completions", { method: "POST", body });

    expect(response.status).toBe(413);
    // routstr-core's envelope: the message is nested under `error`, and the
    // wording has no trailing period, so the SDK's byte-limit classifier
    // (`/^Request body exceeds the \d+ byte limit$/`) recognises it.
    expect(await response.json()).toEqual({
      error: {
        message: `Request body exceeds the ${CAP} byte limit`,
        type: "invalid_request",
        code: 413,
      },
    });
    // The whole point of the guard: an oversized body costs no routing work.
    expect(routed).toHaveLength(0);
    // Nothing was charged or minted, so there is no request to account for.
    expect(await driver.list()).toHaveLength(0);
  });

  it("rejects an oversized body on a non-proxied admin route too", async () => {
    const { call } = await fixture();
    const response = await call("/clients/add", { method: "POST", body: bodyOf(CAP * 4) });
    expect(response.status).toBe(413);
    expect((await response.json() as { error: { code: number } }).error.code).toBe(413);
  });

  it("rejects a chunked body with no content-length once it crosses the cap", async () => {
    const { base, driver, routed } = await fixture();
    // `fetch` sets content-length for a string body, so a chunked upload needs
    // the raw request API: omitting the header is what makes it chunked.
    const { status, text } = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const request = httpRequest(
        `${base}/v1/chat/completions`,
        { method: "POST", headers: { "content-type": "application/json" } },
        (response) => {
          let received = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => { received += chunk; });
          response.on("end", () => resolve({ status: response.statusCode!, text: received }));
          response.on("error", reject);
        },
      );
      // A write error is expected: the daemon refuses mid-upload and closes.
      request.on("error", () => {});
      request.write(bodyOf(CAP * 2));
      request.end();
    });

    expect(status).toBe(413);
    expect(JSON.parse(text).error.message).toBe(`Request body exceeds the ${CAP} byte limit`);
    expect(routed).toHaveLength(0);
    // A chunked body is only measurable after the lifecycle row exists, so that
    // row is finished as the 413 it is rather than left in_progress.
    const rows = await driver.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe("failed");
    expect(rows[0]!.httpStatus).toBe(413);
  });

  it("routes a body at the cap normally", async () => {
    const { call, routed, driver } = await fixture();
    const body = bodyOf(CAP);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(CAP);

    const response = await call("/v1/chat/completions", { method: "POST", body });
    expect(response.status).toBe(200);
    expect(routed).toHaveLength(1);
    expect((await driver.list())[0]!.outcome).toBe("succeeded");
  });

  it("falls back to the routstr-core default for a missing or invalid cap", () => {
    // 20 MiB is routstr-core's `max_request_body_bytes`. An unusable config
    // value must narrow to that default, never widen the guard.
    expect(DEFAULT_MAX_REQUEST_BYTES).toBe(20 * 1024 * 1024);
    expect(resolveMaxRequestBytes(undefined)).toBe(DEFAULT_MAX_REQUEST_BYTES);
    expect(resolveMaxRequestBytes(0)).toBe(DEFAULT_MAX_REQUEST_BYTES);
    expect(resolveMaxRequestBytes(-5)).toBe(DEFAULT_MAX_REQUEST_BYTES);
    expect(resolveMaxRequestBytes(Number.NaN)).toBe(DEFAULT_MAX_REQUEST_BYTES);
    expect(resolveMaxRequestBytes("not-a-number")).toBe(DEFAULT_MAX_REQUEST_BYTES);
    expect(resolveMaxRequestBytes(4096)).toBe(4096);
    expect(resolveMaxRequestBytes("4096")).toBe(4096);
  });

  it("reads a configured cap strictly instead of truncating it", () => {
    // `Number.parseInt` would turn each of these into a tiny cap that rejects
    // virtually every request: "20MB" -> 20, "1e6" -> 1, "10485760.5" ->
    // 10485760. A configured cap must be a plain decimal byte count or nothing.
    for (const bad of ["20MB", "20 MiB", "1e6", "10485760.5", "0x1000", "4096abc", "-1", "0", "", "   "]) {
      expect(parseMaxRequestBytes(bad)).toMatchObject({ ok: false });
      expect(resolveMaxRequestBytes(bad)).toBe(DEFAULT_MAX_REQUEST_BYTES);
    }
    expect(parseMaxRequestBytes(" 4096 ")).toEqual({ ok: true, value: 4096 });
    expect(parseMaxRequestBytes("4096")).toEqual({ ok: true, value: 4096 });
    // No arbitrary minimum: a deliberately small cap is valid configuration.
    expect(resolveMaxRequestBytes("1")).toBe(1);
    expect(resolveMaxRequestBytes(1)).toBe(1);
  });

  it("answers 413 in an envelope the SDK classifier can actually read", async () => {
    const { call } = await fixture();
    const response = await call("/v1/chat/completions", {
      method: "POST",
      body: bodyOf(CAP * 4),
    });
    const parsed = parseCoreError(await response.text(), response.status);

    // The point of the nesting: a flat `{ error: "<string>" }` reaches the SDK
    // as a bare type, and `Request body exceeds ...` must remain matchable.
    expect(parsed.type).toBe("invalid_request");
    expect(parsed.message).toBe(`Request body exceeds the ${CAP} byte limit`);
    // Deliberately not asserting `code`: `parseCoreError` drops a *numeric*
    // code from core's own envelope too, so `code: 413` is not recoverable
    // here and asserting it would pin behaviour that does not exist.
  });
});
