import { describe, expect, it } from "bun:test";
import { EventEmitter } from "events";
import { createSdkStore, createStorageAdapterFromStore } from "@routstr/sdk/bun";
import {
  createMemoryDriver,
  createShardedDiscoveryAdapter,
} from "@routstr/sdk/storage";
import { createDaemonRequestHandler } from "./index";

const PROVIDER_A = "https://provider-a.example/";
const PROVIDER_B = "https://provider-b.example/";
const PROVIDER_C = "https://provider-c.example/";

/** Labels the SDK enables out of the box; `sandbox` deliberately is not one. */
const DEFAULT_LABELS = ["trusted", "verified", "lgtm", "lgtm2"];
const NEGATIVE_LABELS = ["avoid", "suspicious", "blacklisted", "removed"];

function makeReq(method: string, path: string, body?: unknown) {
  const req = new EventEmitter() as any;
  req.method = method;
  req.url = path;
  req.headers = { host: "localhost", "content-type": "application/json" };
  // readBody attaches listeners synchronously; emit on the next tick.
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

function makeStore(
  baseUrlsList: string[],
  extraState: Record<string, unknown> = {},
) {
  const state: any = {
    baseUrlsList,
    disabledProviders: [] as string[],
    manuallyDisabledProviders: [] as string[],
    manuallyEnabledProviders: [] as string[],
    setDisabledProviders: (urls: string[]) => {
      state.disabledProviders = urls;
    },
    setManuallyDisabledProviders: (urls: string[]) => {
      state.manuallyDisabledProviders = urls;
    },
    setManuallyEnabledProviders: (urls: string[]) => {
      state.manuallyEnabledProviders = urls;
    },
    // Reachability slices, written by the SDK's model-refresh pass.
    lastModelsUpdate: {} as Record<string, number>,
    modelsFromAllProviders: {} as Record<string, unknown[]>,
    ...extraState,
  };
  return { getState: () => state, state };
}

/**
 * Mimics the SDK discovery adapter: URLs are normalized, the effective
 * disabled set is review-disabled ∪ manually-disabled minus
 * manually-enabled, and setDisabledProviders *replaces* the review set.
 */
function makeAdapter(baseUrlsList: string[]) {
  let reviewDisabled: string[] = [];
  let manualDisabled: string[] = [];
  let manualEnabled: string[] = [];
  return {
    getBaseUrlsList: () => [...baseUrlsList],
    getDisabledProviders: () =>
      [...new Set([...reviewDisabled, ...manualDisabled])].filter(
        (u) => !manualEnabled.includes(u),
      ),
    getManuallyDisabledProviders: () => [...manualDisabled],
    getManuallyEnabledProviders: () => [...manualEnabled],
    setDisabledProviders: (urls: string[]) => {
      reviewDisabled = [...urls];
    },
    setManuallyDisabledProviders: (urls: string[]) => {
      manualDisabled = [...urls];
    },
    setManuallyEnabledProviders: (urls: string[]) => {
      manualEnabled = [...urls];
    },
    // Test hook: what the kind-38425 review sync would compute.
    _setReviewDisabled: (urls: string[]) => {
      reviewDisabled = [...urls];
    },
    _getReviewDisabled: () => [...reviewDisabled],
  };
}

type ReviewFixture = {
  url: string;
  node: string;
};

type ReviewEntry = {
  node: string;
  label: string;
  createdAt: number;
  id?: string;
};

/**
 * Test double for the SDK ModelManager's review-label API. The policy lives in
 * the SDK now, so the mock mirrors it: default labels ∪ user opt-ins enable a
 * node; negative labels disable; no label fails closed.
 */
function makeModelManager(
  adapter: ReturnType<typeof makeAdapter>,
  providers: ReviewFixture[],
  reviews: ReviewEntry[],
) {
  const providerNodes = new Map<string, Set<string>>();
  for (const { url, node } of providers) {
    const set = providerNodes.get(url) ?? new Set<string>();
    set.add(node);
    providerNodes.set(url, set);
  }

  const latestLabelByNode = new Map<string, string>();
  for (const review of [...reviews].sort((a, b) => a.createdAt - b.createdAt)) {
    latestLabelByNode.set(review.node, review.label.toLowerCase());
  }

  const reviewEvents = reviews.map((review, index) => ({
    id: review.id ?? `rv-${review.node}-${review.label}-${review.createdAt}-${index}`,
    pubkey: "routstr",
    kind: 38425,
    created_at: review.createdAt,
    content: "",
    tags: [
      ["node", review.node],
      ["t", review.label],
    ],
  }));

  let userLabels: string[] = [];
  const enabledLabelSet = () => new Set([...DEFAULT_LABELS, ...userLabels]);
  const normalize = (label: string) => label.trim().toLowerCase();

  const labelsForUrl = (url: string): Array<string | undefined> =>
    [...(providerNodes.get(url) ?? new Set<string>())].map((node) =>
      latestLabelByNode.get(node),
    );

  return {
    getUserEnabledReviewLabels: () => [...userLabels],
    getEnabledReviewLabels: () => [...enabledLabelSet()],
    addUserEnabledReviewLabel: (label: string) => {
      const l = normalize(label);
      if (l && !userLabels.includes(l)) userLabels.push(l);
      return [...userLabels];
    },
    removeUserEnabledReviewLabel: (label: string) => {
      const l = normalize(label);
      userLabels = userLabels.filter((entry) => entry !== l);
      return [...userLabels];
    },
    matchProviderUrlsByLabels: async (
      labels: string[],
      urls: string[] = adapter.getBaseUrlsList(),
    ) => {
      const matchedUrls: string[] = [];
      const matchedLabels: string[] = [];
      const unmatchedLabels: string[] = [];
      for (const raw of labels) {
        const label = normalize(raw);
        if (!label) continue;
        let hit = false;
        for (const url of urls) {
          if (labelsForUrl(url).some((l) => l === label)) {
            hit = true;
            if (!matchedUrls.includes(url)) matchedUrls.push(url);
          }
        }
        if (hit) {
          if (!matchedLabels.includes(label)) matchedLabels.push(label);
        } else if (!unmatchedLabels.includes(label)) {
          unmatchedLabels.push(label);
        }
      }
      return { matchedUrls, matchedLabels, unmatchedLabels };
    },
    syncReviewedProvidersFromNostr: async (urls?: string[]) => {
      const list = urls ?? adapter.getBaseUrlsList();
      const enabled = new Set(adapter.getManuallyEnabledProviders());
      const enabledLabels = enabledLabelSet();
      const recomputed = list.filter((url) => {
        if (enabled.has(url)) return false;
        const labels = labelsForUrl(url);
        const hasEnabled = labels.some((l) => l && enabledLabels.has(l));
        const hasNegative = labels.some((l) => l && NEGATIVE_LABELS.includes(l));
        return hasNegative || !hasEnabled;
      });
      adapter.setDisabledProviders(recomputed);
      return recomputed;
    },
    getProviderReviewIndex: async () => ({
      providerNodes,
      reviewEvents,
      latestLabelByNode,
    }),
  };
}

function makeDeps(overrides: {
  baseUrlsList?: string[];
  providers?: ReviewFixture[];
  reviews?: ReviewEntry[];
  state?: Record<string, unknown>;
  tee?: { mode: "required" };
  reachability?: {
    lastModelsUpdate: Record<string, number>;
    modelsFromAllProviders: Record<string, unknown[]>;
  };
  refreshProvidersAndModels?: () => Promise<void>;
  primeEnclavaProviders?: (force?: boolean) => Promise<void>;
}) {
  const baseUrlsList = overrides.baseUrlsList ?? [PROVIDER_A, PROVIDER_B];
  const providers = overrides.providers ?? [
    { url: PROVIDER_A, node: "nodeA" },
    { url: PROVIDER_B, node: "nodeB" },
  ];
  // Both providers approved by default unless a test overrides the reviews.
  const reviews = overrides.reviews ?? [
    { node: "nodeA", label: "lgtm", createdAt: 10 },
    { node: "nodeB", label: "lgtm", createdAt: 10 },
  ];
  const store = makeStore(baseUrlsList, overrides.state);
  const adapter = {
    ...makeAdapter(baseUrlsList),
    getProviderLastUpdate: (baseUrl: string) =>
      overrides.reachability?.lastModelsUpdate[baseUrl] ?? null,
    getCachedModels: () => overrides.reachability?.modelsFromAllProviders ?? {},
  };
  const modelManager = makeModelManager(adapter, providers, reviews);
  const handler = createDaemonRequestHandler({
    store,
    discoveryAdapter: adapter,
    modelManager,
    ...(overrides.refreshProvidersAndModels ? { refreshProvidersAndModels: overrides.refreshProvidersAndModels } : {}),
    ...(overrides.primeEnclavaProviders ? { primeEnclavaProviders: overrides.primeEnclavaProviders } : {}),
    ...(overrides.tee ? {
      refundClient: { getEnclavaMode: () => overrides.tee!.mode },
      hasEnclavaTransport: true,
      enclavaOrigins: () => baseUrlsList,
    } : {}),
  } as any);
  return { handler, store, adapter, modelManager };
}

async function call(
  handler: Function,
  method: string,
  path: string,
  body?: unknown,
) {
  const res = makeRes();
  await handler(makeReq(method, path, body), res);
  return res;
}

describe("GET /providers", () => {
  it("derives status from the discovery adapter, not the stale store mirror", async () => {
    const { handler, adapter } = makeDeps({});
    // Simulate a scheduled review sync that updated ONLY the adapter
    // (the store mirror lags behind by design).
    adapter._setReviewDisabled([PROVIDER_B]);

    const res = await call(handler, "GET", "/providers");
    expect(res.status).toBe(200);
    const { providers } = res.json().output;
    expect(providers[0]).toMatchObject({
      baseUrl: PROVIDER_A,
      disabled: false,
      manuallyDisabled: false,
      manuallyEnabled: false,
    });
    expect(providers[1]).toMatchObject({
      baseUrl: PROVIDER_B,
      disabled: true,
      manuallyDisabled: false,
      manuallyEnabled: false,
    });
  });

  it("reports manual enable/disable flags from the adapter", async () => {
    const { handler, adapter } = makeDeps({});
    adapter.setManuallyDisabledProviders([PROVIDER_A]);
    adapter.setManuallyEnabledProviders([PROVIDER_B]);

    const res = await call(handler, "GET", "/providers");
    const { providers } = res.json().output;
    expect(providers[0]).toMatchObject({
      disabled: true,
      manuallyDisabled: true,
      manuallyEnabled: false,
    });
    expect(providers[1]).toMatchObject({
      disabled: false,
      manuallyDisabled: false,
      manuallyEnabled: true,
    });
  });
});

describe("GET /providers reachability", () => {
  const FRESH = Date.now() - 60_000;
  const STALE = Date.now() - 7 * 24 * 60 * 60 * 1000;

  /** Store slices the SDK's model-refresh pass leaves behind. */
  const reachabilityState = (
    updates: Record<string, number>,
    models: Record<string, unknown[]> = {},
  ) => ({ lastModelsUpdate: updates, modelsFromAllProviders: models });

  it("reads live sharded adapter updates independently of the legacy store", async () => {
    const driver = createMemoryDriver();
    const { store, hydrate } = createSdkStore({ driver });
    await hydrate;
    store.getState().setBaseUrlsList([PROVIDER_A, PROVIDER_B, PROVIDER_C]);
    const adapter = await createShardedDiscoveryAdapter({ driver });
    const handler = createDaemonRequestHandler({
      store,
      discoveryAdapter: adapter,
    } as any);

    // Before a refresh, no evidence means fail open.
    expect((await call(handler, "GET", "/providers")).json().output.providers)
      .toHaveLength(3);

    // These are the same writes ModelManager makes after successful fetches.
    adapter.setCachedModels({ [PROVIDER_A]: [{ id: "m-1" } as any] });
    adapter.setProviderLastUpdate(PROVIDER_A, FRESH);
    adapter.setProviderLastUpdate(PROVIDER_C, STALE);
    expect(store.getState().lastModelsUpdate).toEqual({});
    expect(store.getState().modelsFromAllProviders).toEqual({});

    const out = (await call(handler, "GET", "/providers")).json().output;
    expect(out.providers).toEqual([
      expect.objectContaining({
        index: 1,
        baseUrl: PROVIDER_A,
        reachable: true,
        lastModelFetchAt: FRESH,
        modelCount: 1,
      }),
    ]);
    expect(out.hiddenCount).toBe(2);

    const all = (await call(handler, "GET", "/providers?all=true")).json().output;
    expect(all.providers[1].unreachableReason).toBe("never-fetched");
    expect(all.providers[2].unreachableReason).toBe("stale");

    // Recovery must be visible immediately without rehydrating SdkStore.
    adapter.setProviderLastUpdate(PROVIDER_B, FRESH);
    expect((await call(handler, "GET", "/providers")).json().output.providers
      .map((p: any) => p.index)).toEqual([1, 2]);
  });

  it("numbers reachable nodes first and unreachable ones at the bottom", async () => {
    // Discovery order puts the dead node first; the list must not inherit it.
    const { handler } = makeDeps({
      baseUrlsList: [PROVIDER_B, PROVIDER_A],
      reachability: reachabilityState({ [PROVIDER_A]: FRESH }),
    });

    const out = (await call(handler, "GET", "/providers")).json().output;
    expect(out.providers).toEqual([
      expect.objectContaining({ index: 1, baseUrl: PROVIDER_A }),
    ]);

    const all = (await call(handler, "GET", "/providers?all=true")).json()
      .output;
    expect(all.providers.map((p: any) => p.baseUrl)).toEqual([
      PROVIDER_A,
      PROVIDER_B,
    ]);
    // Continuous numbering over the ordered list: no gaps from hidden nodes,
    // and the same numbers whether or not `--all` was passed.
    expect(all.providers.map((p: any) => p.index)).toEqual([1, 2]);
  });

  it("hides nodes that never answered and numbers the rest from 1", async () => {
    const { handler } = makeDeps({
      baseUrlsList: [PROVIDER_A, PROVIDER_B, PROVIDER_C],
      reachability: reachabilityState(
        { [PROVIDER_A]: FRESH, [PROVIDER_C]: STALE },
        { [PROVIDER_A]: [{ id: "m-1" }, { id: "m-2" }] },
      ),
    });

    const out = (await call(handler, "GET", "/providers")).json().output;
    // PROVIDER_B never answered, PROVIDER_C is ~a week stale.
    expect(out.providers.map((p: any) => p.baseUrl)).toEqual([PROVIDER_A]);
    expect(out.providers[0]).toMatchObject({
      index: 1,
      reachable: true,
      lastModelFetchAt: FRESH,
      modelCount: 2,
    });
    expect(out.providers[0].unreachableReason).toBeUndefined();
    expect(out).toMatchObject({
      totalCount: 3,
      reachableCount: 1,
      unreachableCount: 2,
      hiddenCount: 2,
      includeUnreachable: false,
    });
  });

  it("reports every node with `all=true`, flagged with why it is unreachable", async () => {
    const { handler } = makeDeps({
      baseUrlsList: [PROVIDER_A, PROVIDER_B, PROVIDER_C],
      reachability: reachabilityState({ [PROVIDER_A]: FRESH, [PROVIDER_C]: STALE }),
    });

    const out = (await call(handler, "GET", "/providers?all=true")).json()
      .output;
    expect(out.providers.map((p: any) => p.baseUrl)).toEqual([
      PROVIDER_A,
      PROVIDER_B,
      PROVIDER_C,
    ]);
    // Numbers are positions in this ordered list, so `providers disable 3`
    // resolves to PROVIDER_C whether or not unreachable nodes are listed.
    expect(out.providers.map((p: any) => p.index)).toEqual([1, 2, 3]);
    expect(out.providers.map((p: any) => p.reachable)).toEqual([
      true,
      false,
      false,
    ]);
    expect(out.providers[1]).toMatchObject({
      lastModelFetchAt: null,
      unreachableReason: "never-fetched",
    });
    expect(out.providers[2]).toMatchObject({
      lastModelFetchAt: STALE,
      unreachableReason: "stale",
    });
    expect(out).toMatchObject({ hiddenCount: 0, includeUnreachable: true });
  });

  it("keeps a manually enabled node listed while it is unreachable", async () => {
    const { handler, adapter } = makeDeps({
      baseUrlsList: [PROVIDER_A, PROVIDER_B],
      reachability: reachabilityState({ [PROVIDER_A]: FRESH }),
    });
    adapter.setManuallyEnabledProviders([PROVIDER_B]);

    const out = (await call(handler, "GET", "/providers")).json().output;
    expect(out.providers.map((p: any) => p.baseUrl)).toEqual([
      PROVIDER_A,
      PROVIDER_B,
    ]);
    expect(out.providers[1]).toMatchObject({
      reachable: false,
      manuallyEnabled: true,
      unreachableReason: "never-fetched",
    });
    expect(out.hiddenCount).toBe(0);
  });

  it("resolves a number against the ordered list, not the discovery position", async () => {
    // Discovery order is [B, A]; A is the only reachable node, so the list
    // shows A as [1] and `providers disable 1` must hit A, not B.
    const { handler, adapter } = makeDeps({
      baseUrlsList: [PROVIDER_B, PROVIDER_A],
      reachability: reachabilityState({ [PROVIDER_A]: FRESH }),
    });

    const res = await call(handler, "POST", "/providers/disable", {
      indices: [1],
    });
    expect(res.status).toBe(200);
    expect(res.json().output.disabled).toEqual([PROVIDER_A]);
    expect(adapter.getManuallyDisabledProviders()).toEqual([PROVIDER_A]);
  });

  it("rejects a number the list never printed and reports the valid range", async () => {
    const { handler } = makeDeps({ baseUrlsList: [PROVIDER_A, PROVIDER_B] });

    // Numbers are 1-based now: `0` is not a provider, and silently doing
    // nothing would look like the command worked.
    for (const action of ["disable", "enable", "nostr-sync"]) {
      const res = await call(handler, "POST", `/providers/${action}`, {
        indices: [0],
      });
      expect(res.status).toBe(400);
      expect(res.json().error).toContain("valid range: 1-2");
      expect(res.json().skipped).toEqual([0]);
    }
  });

  it("reports numbers it could not resolve on a partially valid request", async () => {
    const { handler, adapter } = makeDeps({
      baseUrlsList: [PROVIDER_A, PROVIDER_B],
    });

    const res = await call(handler, "POST", "/providers/enable", {
      indices: [2, 0, 99],
    });
    expect(res.status).toBe(200);
    expect(res.json().output.skipped).toEqual([0, 99]);
    expect(adapter.getManuallyEnabledProviders()).toEqual([PROVIDER_B]);
  });

  it("fails open when no node has answered yet (fresh install, pass running)", async () => {
    const { handler } = makeDeps({
      baseUrlsList: [PROVIDER_A, PROVIDER_B, PROVIDER_C],
    });

    const out = (await call(handler, "GET", "/providers")).json().output;
    // Hiding every node would be worse than showing a dead one.
    expect(out.providers).toHaveLength(3);
    expect(out.providers.every((p: any) => p.reachable === true)).toBe(true);
    expect(out.providers.every((p: any) => p.lastModelFetchAt === null)).toBe(
      true,
    );
    expect(out).toMatchObject({ hiddenCount: 0, unreachableCount: 0 });
  });
});

describe("POST /providers/nostr-sync", () => {
  it("re-enables nothing fail-open: recomputes the review verdict after clearing overrides", async () => {
    // Scenario from review: review-disabled -> manual enable -> scheduled
    // review refresh (adapter review set loses the provider) -> nostr-sync.
    const { handler, store, adapter, modelManager } = makeDeps({
      reviews: [
        { node: "nodeA", label: "sandbox", createdAt: 10 },
        { node: "nodeB", label: "lgtm", createdAt: 10 },
      ],
    });
    adapter._setReviewDisabled([PROVIDER_A]);
    store.state.disabledProviders = [PROVIDER_A];

    // User manually enables the review-rejected provider.
    const enableRes = await call(handler, "POST", "/providers/enable", {
      indices: [1],
    });
    expect(enableRes.status).toBe(200);
    expect(adapter.getDisabledProviders()).not.toContain(PROVIDER_A);

    // Scheduled review refresh runs: SDK skips manually-enabled providers
    // and overwrites the review-disabled set without PROVIDER_A.
    await modelManager.syncReviewedProvidersFromNostr();
    expect(adapter._getReviewDisabled()).toEqual([]);

    // nostr-sync must restore the review verdict, not the stale empty set.
    const res = await call(handler, "POST", "/providers/nostr-sync", {
      indices: [1],
    });
    expect(res.status).toBe(200);
    const out = res.json().output;
    expect(out.providers).toEqual([{ baseUrl: PROVIDER_A, disabled: true }]);

    // Routing state and the store mirror must agree with the verdict.
    expect(adapter.getDisabledProviders()).toContain(PROVIDER_A);
    expect(store.state.disabledProviders).toContain(PROVIDER_A);
    expect(adapter.getManuallyEnabledProviders()).toEqual([]);
    expect(adapter.getManuallyDisabledProviders()).toEqual([]);

    // And providers list must agree with routing.
    const listRes = await call(handler, "GET", "/providers");
    const { providers } = listRes.json().output;
    expect(providers[0].disabled).toBe(true);
  });

  it("returns a manually review-clean provider to enabled", async () => {
    const { handler, adapter } = makeDeps({});
    adapter.setManuallyDisabledProviders([PROVIDER_B]);

    const res = await call(handler, "POST", "/providers/nostr-sync", {
      indices: [2],
    });
    expect(res.status).toBe(200);
    expect(res.json().output.providers).toEqual([
      { baseUrl: PROVIDER_B, disabled: false },
    ]);
    expect(adapter.getManuallyDisabledProviders()).toEqual([]);
  });

  it("rejects requests with no valid indices", async () => {
    const { handler } = makeDeps({});
    for (const indices of [[0.5], [-1], [99], ["x"], [0.5, 99]]) {
      const res = await call(handler, "POST", "/providers/nostr-sync", {
        indices,
      });
      expect(res.status).toBe(400);
      expect(res.json().error).toContain("No valid indices");
    }
  });

  it("reports skipped indices on partial success and dedupes", async () => {
    const { handler } = makeDeps({});
    const res = await call(handler, "POST", "/providers/nostr-sync", {
      indices: [1, 99, 0.5, 1],
    });
    expect(res.status).toBe(200);
    const out = res.json().output;
    expect(out.providers).toEqual([{ baseUrl: PROVIDER_A, disabled: false }]);
    expect(out.skipped).toEqual([99, 0.5]);
  });

  it("rejects a missing indices field", async () => {
    const { handler } = makeDeps({});
    const res = await call(handler, "POST", "/providers/nostr-sync", {});
    expect(res.status).toBe(400);
  });
});

describe("POST /providers/enable (review labels)", () => {
  const sandboxFixture = {
    reviews: [
      { node: "nodeA", label: "lgtm", createdAt: 10 },
      { node: "nodeB", label: "sandbox", createdAt: 10 },
    ],
  };

  it("enabling a provider never claims TEE eligibility; that is decided per request", async () => {
    // Nothing is pinned, so being enabled is the whole story here. Whether the
    // node may serve under `required` is answered by appraising its socket.
    const { handler } = makeDeps({ tee: { mode: "required" } });
    const res = await call(handler, "POST", "/providers/enable", { indices: [2] });
    const out = res.json().output;
    expect(out.enabled).toEqual([PROVIDER_B]);
    // The enable path reports enablement only. TEE eligibility is a property of
    // the node's own claim, so there is no "enabled but ineligible" set to
    // report and the field no longer exists.
    expect("enabledButIneligible" in out).toBe(false);
    expect(out.message).toContain("currently enabled");
  });

  it("opts the label into the policy and enables matching providers", async () => {
    const { handler, adapter, modelManager } = makeDeps(sandboxFixture);
    // Sandbox is disabled by default.
    adapter._setReviewDisabled([PROVIDER_B]);

    const res = await call(handler, "POST", "/providers/enable", {
      labels: ["sandbox"],
    });
    expect(res.status).toBe(200);
    const out = res.json().output;
    expect(out.enabled).toEqual([PROVIDER_B]);
    expect(out.matchedLabels).toEqual(["sandbox"]);
    expect(out.enabledLabels).toContain("sandbox");
    // Enabled by label policy, not a per-URL manual override.
    expect(modelManager.getUserEnabledReviewLabels()).toEqual(["sandbox"]);
    expect(adapter.getManuallyEnabledProviders()).not.toContain(PROVIDER_B);
    expect(adapter.getDisabledProviders()).not.toContain(PROVIDER_B);
  });

  it("matches against the newest review label per node", async () => {
    const { handler, adapter } = makeDeps({
      reviews: [
        { node: "nodeA", label: "lgtm", createdAt: 10 },
        // Older sandbox review is superseded by a newer lgtm: no match.
        { node: "nodeB", label: "sandbox", createdAt: 10 },
        { node: "nodeB", label: "lgtm", createdAt: 20 },
      ],
    });
    const res = await call(handler, "POST", "/providers/enable", {
      labels: ["sandbox"],
    });
    expect(res.json().output.enabled).toEqual([]);
    expect(res.json().output.unmatchedLabels).toEqual(["sandbox"]);
    // The newer lgtm keeps the provider enabled regardless.
    expect(adapter.getDisabledProviders()).not.toContain(PROVIDER_B);
  });

  it("reports labels that matched no provider", async () => {
    const { handler } = makeDeps({});
    const res = await call(handler, "POST", "/providers/enable", {
      labels: ["sandbox", "nope"],
    });
    expect(res.status).toBe(200);
    expect(res.json().output.enabled).toEqual([]);
    expect(res.json().output.unmatchedLabels).toEqual(["sandbox", "nope"]);
  });

  it("accepts indices and labels together", async () => {
    const { handler, adapter } = makeDeps(sandboxFixture);
    const res = await call(handler, "POST", "/providers/enable", {
      indices: [1],
      labels: ["sandbox"],
    });
    expect(res.status).toBe(200);
    const out = res.json().output;
    expect(out.enabled.sort()).toEqual([PROVIDER_A, PROVIDER_B].sort());
    // Index target is a per-URL manual override; the label is policy-level.
    expect(adapter.getManuallyEnabledProviders()).toEqual([PROVIDER_A]);
  });

  it("rejects a request with neither indices nor labels", async () => {
    const { handler } = makeDeps({});
    const res = await call(handler, "POST", "/providers/enable", {});
    expect(res.status).toBe(400);
  });
});

describe("POST /providers/disable (review labels)", () => {
  it("dropping a label returns matching providers to the review verdict", async () => {
    const { handler, adapter, modelManager } = makeDeps({
      reviews: [
        { node: "nodeA", label: "lgtm", createdAt: 10 },
        { node: "nodeB", label: "sandbox", createdAt: 10 },
      ],
    });

    await call(handler, "POST", "/providers/enable", { labels: ["sandbox"] });
    expect(adapter.getDisabledProviders()).not.toContain(PROVIDER_B);

    const res = await call(handler, "POST", "/providers/disable", {
      labels: ["sandbox"],
    });
    expect(res.status).toBe(200);
    const out = res.json().output;
    expect(out.disabled).toContain(PROVIDER_B);
    expect(out.matchedLabels).toEqual(["sandbox"]);
    expect(modelManager.getUserEnabledReviewLabels()).toEqual([]);
    expect(adapter.getDisabledProviders()).toContain(PROVIDER_B);
  });

  it("rejects a request with neither indices nor labels", async () => {
    const { handler } = makeDeps({});
    const res = await call(handler, "POST", "/providers/disable", {});
    expect(res.status).toBe(400);
  });
});

describe("provider policy effective results", () => {
  const sandboxFixture = {
    reviews: [
      { node: "nodeA", label: "lgtm", createdAt: 10 },
      { node: "nodeB", label: "sandbox", createdAt: 10 },
    ],
  };

  it("does not report a manually disabled label match as enabled", async () => {
    const { handler, adapter } = makeDeps(sandboxFixture);
    await call(handler, "POST", "/providers/disable", { indices: [2] });
    const res = await call(handler, "POST", "/providers/enable", { labels: ["sandbox"] });
    expect(res.status).toBe(200);
    expect(res.json().output).toMatchObject({
      enabled: [], matchedUrls: [PROVIDER_B], remainingDisabled: [PROVIDER_B],
      enabledLabels: ["sandbox"],
    });
    expect(res.json().output.message).toContain("0 targeted provider(s) currently enabled");
    expect(adapter.getManuallyDisabledProviders()).toEqual([PROVIDER_B]);
    expect(adapter.getDisabledProviders()).toContain(PROVIDER_B);
  });

  it("does not report a manually enabled label match as disabled", async () => {
    const { handler, adapter } = makeDeps(sandboxFixture);
    await call(handler, "POST", "/providers/enable", { indices: [2], labels: ["sandbox"] });
    const res = await call(handler, "POST", "/providers/disable", { labels: ["sandbox"] });
    expect(res.json().output).toMatchObject({
      disabled: [], matchedUrls: [PROVIDER_B], remainingEnabled: [PROVIDER_B],
      enabledLabels: [],
    });
    expect(res.json().output.message).toContain("0 targeted provider(s) currently disabled");
    expect(adapter.getManuallyEnabledProviders()).toEqual([PROVIDER_B]);
    expect(adapter.getDisabledProviders()).not.toContain(PROVIDER_B);
  });

  it("reports immutable default labels and providers that remain enabled", async () => {
    const { handler, adapter } = makeDeps({});
    const res = await call(handler, "POST", "/providers/disable", { labels: ["LGTM"] });
    expect(res.json().output).toMatchObject({
      disabled: [], matchedUrls: [PROVIDER_A, PROVIDER_B],
      remainingEnabled: [PROVIDER_A, PROVIDER_B], enabledLabels: [],
      enabledReviewLabels: DEFAULT_LABELS,
    });
    expect(adapter.getDisabledProviders()).toEqual([]);
  });

  it("partitions mixed index and label targets by effective state", async () => {
    const { handler } = makeDeps(sandboxFixture);
    await call(handler, "POST", "/providers/disable", { indices: [2] });
    const res = await call(handler, "POST", "/providers/enable", { indices: [1], labels: ["sandbox"] });
    expect(res.json().output).toMatchObject({
      enabled: [PROVIDER_A], matchedUrls: [PROVIDER_B], remainingDisabled: [PROVIDER_B],
    });
  });

  it("does not claim a transition when an index is already enabled", async () => {
    const { handler } = makeDeps({});
    const res = await call(handler, "POST", "/providers/enable", { indices: [1] });
    expect(res.json().output.enabled).toEqual([PROVIDER_A]);
    expect(res.json().output.message).toBe("1 targeted provider(s) currently enabled.");
  });
});

describe("provider policy concurrent requests", () => {
  for (const action of ["enable", "disable"] as const) {
    for (const mixed of [false, true]) {
      it(`${action} with ${mixed ? "indices and labels" : "labels only"} preserves concurrent manual changes`, async () => {
        const { handler, store, adapter, modelManager } = makeDeps({});
        const opposite = action === "enable" ? "disable" : "enable";
        if (action === "disable") {
          await call(handler, "POST", "/providers/disable", { indices: [1] });
        }

        let signalEntered!: () => void;
        let release!: () => void;
        const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const match = modelManager.matchProviderUrlsByLabels;
        modelManager.matchProviderUrlsByLabels = async (...args) => {
          signalEntered();
          await gate;
          return match(...args);
        };

        // A label-only operation must not even persist replacement manual arrays.
        let manualWrites = 0;
        const state = store.getState();
        const setDisabled = state.setManuallyDisabledProviders;
        const setEnabled = state.setManuallyEnabledProviders;
        state.setManuallyDisabledProviders = (urls: string[]) => {
          manualWrites++;
          setDisabled(urls);
        };
        state.setManuallyEnabledProviders = (urls: string[]) => {
          manualWrites++;
          setEnabled(urls);
        };

        const pending = call(handler, "POST", `/providers/${action}`, {
          labels: ["lgtm"],
          ...(mixed ? { indices: [2] } : {}),
        });
        await entered;
        let concurrentWrites = 0;
        try {
          const concurrent = await call(handler, "POST", `/providers/${opposite}`, {
            indices: [1],
          });
          expect(concurrent.status).toBe(200);
          concurrentWrites = manualWrites;
        } finally {
          release();
        }
        expect((await pending).status).toBe(200);
        expect(manualWrites - concurrentWrites).toBe(mixed ? 2 : 0);

        const disabled = action === "enable" ? [PROVIDER_A] : mixed ? [PROVIDER_B] : [];
        const enabled = action === "disable" ? [PROVIDER_A] : mixed ? [PROVIDER_B] : [];
        expect(store.state.manuallyDisabledProviders).toEqual(disabled);
        expect(store.state.manuallyEnabledProviders).toEqual(enabled);
        expect(adapter.getManuallyDisabledProviders()).toEqual(disabled);
        expect(adapter.getManuallyEnabledProviders()).toEqual(enabled);
        expect(adapter.getDisabledProviders()).toEqual(disabled);
      });
    }
  }
});

describe("GET /providers/reviews", () => {
  it("reports each provider's review events, latest labels and enabled labels", async () => {
    const { handler } = makeDeps({
      reviews: [{ node: "nodeA", label: "sandbox", createdAt: 10, id: "rv1" }],
    });
    const res = await call(handler, "GET", "/providers/reviews");
    expect(res.status).toBe(200);
    const out = res.json().output;
    expect(out.enabledLabels).toEqual(DEFAULT_LABELS);
    const providerA = out.providers.find((p: any) => p.baseUrl === PROVIDER_A);
    expect(providerA.reviewCount).toBe(1);
    expect(providerA.labels).toEqual(["sandbox"]);
    expect(providerA.reviews[0]).toMatchObject({
      eventId: "rv1",
      label: "sandbox",
      nodePubkey: "nodeA",
    });
  });

  it("numbers providers the way `providers list` does", async () => {
    const FRESH = Date.now() - 60_000;
    // Discovery order is [B, A]; A is reachable, so it is listed first.
    const { handler } = makeDeps({
      baseUrlsList: [PROVIDER_B, PROVIDER_A],
      reachability: {
        lastModelsUpdate: { [PROVIDER_A]: FRESH },
        modelsFromAllProviders: {},
      },
    });

    const out = (await call(handler, "GET", "/providers/reviews")).json().output;
    expect(out.providers.map((p: any) => [p.index, p.baseUrl])).toEqual([
      [1, PROVIDER_A],
      [2, PROVIDER_B],
    ]);
  });
});

describe("wallet errors", () => {
  it("maps a WalletHttpError onto its HTTP status", async () => {
    const handler = createDaemonRequestHandler({
      walletClient: { getMintQuote: async () => null },
    } as any);
    const res = await call(handler, "GET", "/wallet/receive/bolt11/missing");
    expect(res.status).toBe(404);
    expect(res.json()).toEqual({ error: "Mint quote not found" });
  });
});

describe("GET /providers?refresh=true", () => {
  it("primes covered identities with force; a plain read does neither", async () => {
    const primed: (boolean | undefined)[] = [];
    let refreshed = 0;
    const { handler } = makeDeps({
      refreshProvidersAndModels: async () => {
        refreshed += 1;
      },
      primeEnclavaProviders: async (force?: boolean) => {
        primed.push(force);
      },
    });
    expect((await call(handler, "GET", "/providers")).status).toBe(200);
    expect(refreshed).toBe(0);
    expect(primed).toEqual([]);

    expect((await call(handler, "GET", "/providers?refresh=true")).status).toBe(200);
    expect(refreshed).toBe(1);
    expect(primed).toEqual([true]);
  });
});

describe("/keys/api/delete", () => {
  async function setup(mint: string | null = "https://mint.example/") {
    const { store, hydrate } = createSdkStore({ driver: createMemoryDriver() });
    await hydrate;
    const storage = createStorageAdapterFromStore(store);
    const original = { baseUrl: PROVIDER_A, key: "original", balance: 42, lastUsed: null };
    store.getState().setApiKeys([original]);
    const manager = { refundApiKey: async () => ({ success: false }) };
    const handler = createDaemonRequestHandler({
      storageAdapter: storage,
      walletAdapter: { getActiveMintUrl: () => mint, getBalances: async () => ({}) },
      refundClient: { getBalanceManager: () => manager },
    } as never);
    const remove = () => call(handler, "DELETE", `/keys/api/delete?baseUrl=${PROVIDER_A}`);
    return { handler, manager, storage, store, original, remove };
  }

  it("keeps the key and balance until a retry settles the refund", async () => {
    const { manager, storage, original, remove } = await setup();
    const failed = await remove();
    expect(storage.getApiKey(PROVIDER_A)).toMatchObject(original);
    expect(failed.status).toBe(502);
    expect(failed.json().error).toContain("key was kept");
    expect(failed.json().output).toMatchObject({ removed: false, refunded: false });

    manager.refundApiKey = async () => {
      storage.removeApiKey(PROVIDER_A);
      return { success: true, refundedAmount: 42000 };
    };
    expect((await remove()).json().output).toMatchObject({
      removed: true, refunded: true, refundedAmount: 42,
    });
    expect((await remove()).json().output.removed).toBe(false);
  });

  it("reports removal without a refund when the SDK retires a missing key", async () => {
    const { manager, storage, remove } = await setup();
    manager.refundApiKey = async () => {
      storage.removeApiKey(PROVIDER_A);
      return { success: false, message: "Key not found, removed dead API key" };
    };
    const res = await remove();
    expect(res.json().output).toMatchObject({ removed: true, refunded: false });
    expect(res.status).toBe(502);
    expect(res.json().error).toContain("no longer stored");
  });

  it("keeps the key when the SDK skips a busy provider", async () => {
    const { manager, storage, original, remove } = await setup();
    manager.refundApiKey = async () => ({ success: false, skipped: true });
    const res = await remove();
    expect(storage.getApiKey(PROVIDER_A)).toMatchObject(original);
    expect(res.status).toBe(409);
  });

  it("keeps the key when no mint is available", async () => {
    const { handler, storage, original } = await setup(null);
    const res = await call(handler, "POST", "/keys/api/delete", { baseUrl: PROVIDER_A });
    expect(storage.getApiKey(PROVIDER_A)).toMatchObject(original);
    expect(res.status).toBe(409);
    expect(res.json().error).toContain("--mint-url");
  });

  it("never deletes a replacement key when the original refund throws", async () => {
    const { manager, storage, original, remove } = await setup();
    manager.refundApiKey = async () => {
      storage.removeApiKey(PROVIDER_A);
      storage.setApiKey(PROVIDER_A, "replacement");
      throw new Error("Connection lost");
    };
    const res = await remove();
    expect(storage.getApiKey(PROVIDER_A)?.key).toBe("replacement");
    expect(res.status).toBe(502);
    expect(res.json().output).toMatchObject({ baseUrl: original.baseUrl, removed: true, refunded: false });
  });

  it("--force removes the key when the refund fails and reports a warning", async () => {
    const { handler, manager, storage } = await setup();
    manager.refundApiKey = async () => ({ success: false, message: "provider offline" });
    const res = await call(handler, "DELETE", `/keys/api/delete?baseUrl=${PROVIDER_A}&force=true`);
    expect(storage.getApiKey(PROVIDER_A)).toBeNull();
    expect(res.status).toBe(200);
    expect(res.json().output).toMatchObject({
      baseUrl: PROVIDER_A,
      removed: true,
      refunded: false,
      forced: true,
      refundMessage: "provider offline",
    });
    expect(res.json().output.message).toContain("--force");
  });

  it("--force removes the key when no mint is available", async () => {
    const { handler, storage } = await setup(null);
    const res = await call(handler, "POST", "/keys/api/delete", {
      baseUrl: PROVIDER_A,
      force: true,
    });
    expect(storage.getApiKey(PROVIDER_A)).toBeNull();
    expect(res.status).toBe(200);
    expect(res.json().output).toMatchObject({
      removed: true,
      refunded: false,
      forced: true,
      refundMessage: "No mint available to refund to",
    });
  });

  it("--force refuses to delete a key with an unresolved refund claim", async () => {
    const { handler, store, storage, original, manager } = await setup();
    store.getState().setApiKeys([{ ...original, refundPendingAt: Date.now() }]);
    manager.refundApiKey = async () => ({ success: false, message: "timed out" });
    const res = await call(handler, "DELETE", `/keys/api/delete?baseUrl=${PROVIDER_A}&force=true`);
    expect(storage.getApiKey(PROVIDER_A)?.key).toBe("original");
    expect(res.status).toBe(409);
    expect(res.json().error).toContain("unresolved");
    expect(res.json().output).toMatchObject({ removed: false, refunded: false, refundPending: true });
  });

  it("--force never deletes a replacement key", async () => {
    const { handler, manager, storage } = await setup();
    manager.refundApiKey = async () => {
      storage.removeApiKey(PROVIDER_A);
      storage.setApiKey(PROVIDER_A, "replacement");
      return { success: false, message: "Refund not confirmed" };
    };
    const res = await call(handler, "DELETE", `/keys/api/delete?baseUrl=${PROVIDER_A}&force=true`);
    expect(storage.getApiKey(PROVIDER_A)?.key).toBe("replacement");
    expect(res.status).toBe(200);
    expect(res.json().output).toMatchObject({ removed: true, refunded: false, forced: true });
  });

  it("--force refuses to delete a key during an unresolved top-up", async () => {
    const { handler, manager, storage, original } = await setup();
    storage.addXcashuToken(PROVIDER_A, "cashu-pending");
    storage.setXcashuTopUpState?.(PROVIDER_A, "cashu-pending", "pending");
    manager.refundApiKey = async () => {
      // The SDK reports an active top-up as a skipped refund; it must not look
      // like a harmless missing balance.
      return { success: false, skipped: true, message: "Provider wallet operation locked; topup in progress" };
    };
    const res = await call(handler, "DELETE", `/keys/api/delete?baseUrl=${PROVIDER_A}&force=true`);
    expect(storage.getApiKey(PROVIDER_A)).toMatchObject(original);
    expect(res.status).toBe(409);
    expect(res.json().error).toContain("top-up");
    expect(res.json().output).toMatchObject({ removed: false, refunded: false, topUpPending: true });
  });

  it("--force refuses to delete a key with an open Lightning top-up invoice", async () => {
    const { handler, manager, storage, store, original } = await setup();
    store.getState().setLightningInvoices({
      [PROVIDER_A]: [{
        baseUrl: PROVIDER_A, purpose: "topup", invoiceId: "inv-1", bolt11: "lnbc1test",
        amountSats: 1000, paymentHash: "hash", expiresAt: Math.floor(Date.now() / 1000) + 3600,
        createdAt: Date.now(), paymentPendingAt: Date.now(),
      }],
    });
    manager.refundApiKey = async () => ({ success: false, message: "provider offline" });
    const res = await call(handler, "POST", "/keys/api/delete", { baseUrl: PROVIDER_A, force: true });
    expect(storage.getApiKey(PROVIDER_A)).toMatchObject(original);
    expect(res.status).toBe(409);
    expect(res.json().output).toMatchObject({ removed: false, refunded: false, topUpPending: true });
  });

  it("--force deletes the key when the top-up ledger has only a leftover cleanup row", async () => {
    const { handler, manager, storage } = await setup();
    storage.addXcashuToken(PROVIDER_A, "cashu-settled");
    storage.setXcashuTopUpState?.(PROVIDER_A, "cashu-settled", "unsent");
    manager.refundApiKey = async () => ({ success: false, message: "provider offline" });
    const res = await call(handler, "DELETE", `/keys/api/delete?baseUrl=${PROVIDER_A}&force=true`);
    expect(res.status).toBe(200);
    expect(storage.getApiKey(PROVIDER_A)).toBeNull();
    expect(res.json().output).toMatchObject({ removed: true, forced: true });
  });

  it("--force refuses to delete a key while its top-up ledger row still awaits cleanup", async () => {
    const { handler, manager, storage, original } = await setup();
    storage.addXcashuToken(PROVIDER_A, "cashu-settled");
    storage.setXcashuTopUpState?.(PROVIDER_A, "cashu-settled", "settled_cleanup_pending");
    manager.refundApiKey = async () => ({ success: false, message: "provider offline" });
    const res = await call(handler, "DELETE", `/keys/api/delete?baseUrl=${PROVIDER_A}&force=true`);
    expect(res.status).toBe(409);
    expect(storage.getApiKey(PROVIDER_A)).toMatchObject(original);
  });
});
