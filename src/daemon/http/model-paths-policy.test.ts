import { describe, expect, it } from "bun:test";
import { EventEmitter } from "events";
import { createDaemonRequestHandler } from "./index";

/**
 * `/model-paths/policy` is the read/write route behind
 * `routstrd model-paths show|set|nostr-sync`. The interesting cases are the
 * refusals: a write with no identity, and a write that would silently clear
 * every override.
 */

function makeReq(method: string, path: string, body?: unknown) {
  const req = new EventEmitter() as any;
  req.method = method;
  req.url = path;
  req.headers = { host: "localhost", "content-type": "application/json" };
  setImmediate(() => {
    if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
    req.emit("end");
  });
  return req;
}

function makeRes() {
  const res: any = {
    status: 0,
    body: "",
    writeHead(status: number) {
      res.status = status;
      return res;
    },
    end(chunk?: string) {
      if (chunk) res.body += chunk;
      return res;
    },
    json() {
      return JSON.parse(res.body);
    },
  };
  return res;
}

async function call(handler: Function, method: string, path: string, body?: unknown) {
  const res = makeRes();
  await handler(makeReq(method, path, body), res);
  return res;
}

function makeDeps(options: {
  identityPubkey?: string;
  source?: "local" | "nostr" | "none";
} = {}) {
  const writes: Record<string, unknown>[] = [];
  const handler = createDaemonRequestHandler({
    store: { getState: () => ({}) },
    discoveryAdapter: {},
    modelManager: {
      getIdentityPubkey: () => options.identityPubkey,
    },
    getModelPathPolicySource: () => ({
      source: options.source ?? "none",
      policy: options.source && options.source !== "none" ? { routes: [] } : undefined,
    }),
    setLocalModelPaths: async (models: Record<string, unknown>) => {
      writes.push(models);
      return models;
    },
  } as any);
  return { handler, writes };
}

describe("/model-paths/policy", () => {
  it("reports which tier supplies the policy", async () => {
    const { handler } = makeDeps({ identityPubkey: "abc", source: "local" });
    const res = await call(handler, "GET", "/model-paths/policy?model=deepseek");
    expect(res.status).toBe(200);
    expect(res.json().output).toMatchObject({
      model: "deepseek",
      source: "local",
      local: true,
      identityConfigured: true,
    });
  });

  it("distinguishes no policy from a local policy", async () => {
    const { handler } = makeDeps({ identityPubkey: "abc", source: "none" });
    const res = await call(handler, "GET", "/model-paths/policy?model=deepseek");
    expect(res.json().output).toMatchObject({ source: "none", local: false });
  });

  it("requires a model id", async () => {
    const { handler } = makeDeps({ identityPubkey: "abc" });
    const res = await call(handler, "GET", "/model-paths/policy");
    expect(res.status).toBe(400);
  });

  it("refuses a write when no identity is configured", async () => {
    // Without an nsec there is nothing to sign with, so pretending to save
    // would leave the operator with an override that never applies.
    const { handler, writes } = makeDeps({});
    const res = await call(handler, "POST", "/model-paths/policy", {
      models: { deepseek: { routes: [{ url: "https://a.example/v1" }] } },
    });
    expect(res.status).toBe(409);
    expect(writes).toHaveLength(0);
  });

  it("refuses a payload whose models field is missing or not an object", async () => {
    const { handler, writes } = makeDeps({ identityPubkey: "abc" });
    for (const body of [{}, { models: [] }, { models: "x" }, { models: null }]) {
      const res = await call(handler, "POST", "/model-paths/policy", body);
      expect(res.status).toBe(400);
    }
    expect(writes).toHaveLength(0);
  });

  it("writes a local policy and reports it applied", async () => {
    const { handler, writes } = makeDeps({ identityPubkey: "abc" });
    const res = await call(handler, "POST", "/model-paths/policy", {
      models: { deepseek: { routes: [{ url: "https://a.example/v1" }] } },
    });
    expect(res.status).toBe(200);
    expect(writes).toHaveLength(1);
    expect(res.json().output.message).toMatch(/saved/i);
  });

  it("clears the local policy with an empty models object", async () => {
    const { handler, writes } = makeDeps({ identityPubkey: "abc" });
    const res = await call(handler, "POST", "/model-paths/policy", { models: {} });
    expect(res.status).toBe(200);
    expect(writes).toEqual([{}]);
    expect(res.json().output.message).toMatch(/cleared/i);
  });
});
