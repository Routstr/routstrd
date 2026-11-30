import { describe, expect, it } from "bun:test";
import { EventEmitter } from "events";
import { createDaemonRequestHandler } from "./index";
import { createModelService } from "../models";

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

/**
 * The route's deps are optional so older test doubles keep working, which means
 * a service that computes policy can still reach a handler that never sees it.
 * This composes the two real layers the daemon wires together, so the contract
 * between them (shape, and the clear-returns-to-advertiser behaviour) is
 * exercised without booting a daemon.
 */
describe("/model-paths/policy over createModelService", () => {
  const MODEL_ID = "deepseek-v4.1-flash-1017";
  const advertiser = {
    [MODEL_ID]: { routes: [{ url: "https://advertiser.example/v1" }] },
  };

  function wire(autoModelPath = false) {
    let local: Record<string, unknown> = {};
    const isUnpinned = (entry: unknown) =>
      (entry as { unpinned?: boolean })?.unpinned === true;
    // Mirrors the SDK projection: the local document decides per key, an
    // opt-out removes the advertiser's entry without producing a policy.
    const effective = () => {
      const merged: Record<string, unknown> = {};
      const localKeys = new Set(Object.keys(local));
      for (const [key, policy] of Object.entries(advertiser)) {
        if (!localKeys.has(key)) merged[key] = policy;
      }
      for (const [key, entry] of Object.entries(local)) {
        if (!isUnpinned(entry)) merged[key] = entry;
      }
      return merged;
    };
    const manager = {
      getModelIdMappings: () => ({}),
      getModelPathWhitelist: effective,
      getLocalModelPathWhitelist: () => local,
      getLocalModelPathDocument: () => local,
      getIdentityPubkey: () => "identity-pubkey",
      getModelPathPolicySource: (id: string) => {
        const entry = Object.hasOwn(local, id) ? local[id] : undefined;
        if (entry) return isUnpinned(entry) ? "unpinned" : "local";
        return Object.hasOwn(advertiser, id) ? "nostr" : "none";
      },
      setModelPathWhitelistFromIdentity: async (
        entries: Record<string, unknown>,
        options: { merge?: boolean; remove?: readonly string[] } = {},
      ) => {
        const next: Record<string, unknown> = options.merge ? { ...local } : {};
        for (const key of options.remove ?? []) delete next[key];
        Object.assign(next, entries);
        local = next;
        return effective();
      },
    };
    const service = createModelService(
      manager as never,
      {} as never,
      {} as never,
    );
    const handler = createDaemonRequestHandler({
      store: { getState: () => ({}) },
      discoveryAdapter: {},
      modelManager: manager,
      autoModelPath,
      getModelPathPolicySource: service.getModelPathPolicySource,
      setLocalModelPaths: service.setLocalModelPaths,
    } as any);
    return { handler, service };
  }

  for (const enabled of [true, false]) {
    it(`patches local models without copying advertiser keys (autoModelPath=${enabled})`, async () => {
      const { handler, service } = wire(enabled);
      const update = (model: string) => call(handler, "PATCH", "/model-paths/policy", {
        models: { [model]: { routes: [{ url: "https://local.example/v1" }] } },
      });
      const [, second] = await Promise.all([update("model-A"), update("model-B")]);
      expect(second.status).toBe(200);
      expect(second.json().output.autoModelPath).toBe(enabled);
      expect(service.getModelPathPolicySource("model-A").source).toBe("local");
      expect(service.getModelPathPolicySource("model-B").source).toBe("local");
      expect(service.getModelPathPolicySource(MODEL_ID).source).toBe("nostr");
      const empty = await call(handler, "PATCH", "/model-paths/policy", { models: {} });
      expect(empty.status).toBe(400);
      expect(service.getModelPathPolicySource("model-A").source).toBe("local");
    });
  }

  it("serves the advertiser's policy until a local one is written, then the local one, then back", async () => {
    const { handler } = wire();

    const before = await call(handler, "GET", `/model-paths/policy?model=${MODEL_ID}`);
    expect(before.status).toBe(200);
    expect(before.json().output).toMatchObject({ source: "nostr", local: false });
    expect(before.json().output.policy.routes[0].url).toBe(
      "https://advertiser.example/v1",
    );

    const written = await call(handler, "POST", "/model-paths/policy", {
      models: { [MODEL_ID]: { routes: [{ url: "https://local.example/v1" }] } },
    });
    expect(written.status).toBe(200);

    const afterWrite = await call(handler, "GET", `/model-paths/policy?model=${MODEL_ID}`);
    expect(afterWrite.json().output).toMatchObject({ source: "local", local: true });
    expect(afterWrite.json().output.policy.routes[0].url).toBe(
      "https://local.example/v1",
    );

    const cleared = await call(handler, "POST", "/model-paths/policy", { models: {} });
    expect(cleared.status).toBe(200);

    const afterClear = await call(handler, "GET", `/model-paths/policy?model=${MODEL_ID}`);
    expect(afterClear.json().output).toMatchObject({ source: "nostr", local: false });
    expect(afterClear.json().output.policy.routes[0].url).toBe(
      "https://advertiser.example/v1",
    );
  });

  it("pins, unpins and unsets one model without disturbing the others", async () => {
    const { handler, service } = wire();
    expect(service.getModelPathPolicySource(MODEL_ID).source).toBe("nostr");

    const pinned = await call(handler, "PATCH", "/model-paths/policy", {
      models: { "model-A": { routes: [{ url: "https://local-a.example/v1" }] } },
    });
    expect(pinned.status).toBe(200);

    const unpinned = await call(handler, "PATCH", "/model-paths/policy", {
      models: { "model-B": { unpinned: true } },
    });
    expect(unpinned.status).toBe(200);
    expect(service.getModelPathPolicySource("model-A").source).toBe("local");
    expect(service.getModelPathPolicySource("model-B").source).toBe("unpinned");
    expect(service.getModelPathPolicySource(MODEL_ID).source).toBe("nostr");

    const unset = await call(handler, "PATCH", "/model-paths/policy", {
      models: {},
      remove: ["model-A"],
    });
    expect(unset.status).toBe(200);
    expect(service.getModelPathPolicySource("model-A").source).toBe("none");
    expect(service.getModelPathPolicySource("model-B").source).toBe("unpinned");
  });

  it("reports an opt-out as local but not as a policy", async () => {
    const { handler } = wire();
    await call(handler, "PATCH", "/model-paths/policy", {
      models: { [MODEL_ID]: { unpinned: true } },
    });
    const res = await call(handler, "GET", `/model-paths/policy?model=${MODEL_ID}`);
    expect(res.json().output).toMatchObject({
      source: "unpinned",
      local: true,
      policy: null,
    });
  });

  it("rejects a malformed remove list", async () => {
    const { handler } = wire();
    for (const remove of ["model", [1], [""], [null]]) {
      const res = await call(handler, "PATCH", "/model-paths/policy", {
        models: {},
        remove,
      });
      expect(res.status).toBe(400);
    }
  });
});
