import { describe, it, expect } from "bun:test";
import { ProviderManager, clearModelPathsCache, type SdkStore } from "@routstr/sdk/bun";
import { createModelService } from "./models";

/**
 * `ensureProvidersBootstrapped` must mirror discovery into the SdkStore:
 *
 * - the review-disabled provider set (kind 38425), because `providers list`
 *   and the per-model provider views read the store, so without this a fresh
 *   install reports "0 disabled" while routing silently excludes them;
 * - the discovered base URL list, because the CLI lists providers from the
 *   store. It is replaced rather than merged, so a shrinking discovery result
 *   cannot leave URLs visible that routing no longer uses.
 */
describe("createModelService.ensureProvidersBootstrapped", () => {
  function makeStore(initialBaseUrls: string[] = []) {
    const disabledCalls: string[][] = [];
    const baseUrlCalls: string[][] = [];
    const state: Record<string, unknown> = {
      baseUrlsList: initialBaseUrls,
      setBaseUrlsList: (urls: string[]) => {
        state.baseUrlsList = urls;
        baseUrlCalls.push(urls);
      },
      disabledProviders: [],
      setDisabledProviders: (urls: string[]) => {
        state.disabledProviders = urls;
        disabledCalls.push(urls);
      },
      manuallyDisabledProviders: [],
      manuallyEnabledProviders: [],
    };

    return {
      store: { getState: () => state } as unknown as SdkStore,
      state,
      baseUrlCalls,
      disabledCalls,
    };
  }

  function makeModelManager(
    providers: string[],
    reviewedDisabled: string[] | null,
  ) {
    return {
      bootstrapProviders: async () => providers,
      syncReviewedProvidersFromNostr: async () => reviewedDisabled,
    } as never;
  }

  it("mirrors review-disabled providers into the store after bootstrap", async () => {
    const { store, state, disabledCalls } = makeStore();
    const modelManager = makeModelManager(
      ["https://ok.example/", "https://bad.example/"],
      ["https://bad.example/"],
    );
    const service = createModelService(
      modelManager as never,
      {} as never,
      store,
    );

    await service.ensureProvidersBootstrapped();

    expect(disabledCalls).toEqual([["https://bad.example/"]]);
    expect(state.disabledProviders).toEqual(["https://bad.example/"]);
  });

  it("leaves the store unchanged when review sync reports no change (null)", async () => {
    const { store, state, disabledCalls } = makeStore(["https://ok.example/"]);
    const modelManager = makeModelManager(
      ["https://ok.example/", "https://new.example/"],
      null,
    );
    const service = createModelService(
      modelManager as never,
      {} as never,
      store,
    );

    await service.ensureProvidersBootstrapped();

    expect(disabledCalls).toEqual([]);
    expect(state.disabledProviders).toEqual([]);
  });

  it("adds discovered providers to the store list", async () => {
    const { store, state, baseUrlCalls } = makeStore(["https://ok.example/"]);
    const modelManager = makeModelManager(
      ["https://ok.example/", "https://new.example/"],
      null,
    );
    const service = createModelService(
      modelManager as never,
      {} as never,
      store,
    );

    await service.ensureProvidersBootstrapped();

    expect(baseUrlCalls).toEqual([
      ["https://ok.example/", "https://new.example/"],
    ]);
    expect(state.baseUrlsList).toEqual([
      "https://ok.example/",
      "https://new.example/",
    ]);
  });

  it("replaces a stale store list instead of merging into it", async () => {
    // A bootstrap regression (or a provider unpublishing) shrinking the
    // discovered set must not leave the dropped URLs in `providers list`.
    const { store, state, baseUrlCalls } = makeStore([
      "https://gone.example/",
      "https://stale.example/",
      "https://ok.example/",
    ]);
    const modelManager = makeModelManager(["https://ok.example/"], []);
    const service = createModelService(
      modelManager as never,
      {} as never,
      store,
    );

    await service.ensureProvidersBootstrapped();

    expect(baseUrlCalls).toEqual([["https://ok.example/"]]);
    expect(state.baseUrlsList).toEqual(["https://ok.example/"]);
  });

  it("does not rewrite the store list when discovery already matches", async () => {
    const { store, baseUrlCalls } = makeStore([
      "https://a.example/",
      "https://b.example/",
    ]);
    const modelManager = makeModelManager(
      ["https://b.example/", "https://a.example/"],
      [],
    );
    const service = createModelService(
      modelManager as never,
      {} as never,
      store,
    );

    await service.ensureProvidersBootstrapped();

    expect(baseUrlCalls).toEqual([]);
  });
});

/**
 * `getRoutstr21Models` must resolve each routstr21 id against the aggregated
 * provider models even when the surviving entry is a provider's raw model
 * under a mapped variant id (e.g. z-ai-glm-5-3-flash for glm-5.3-flash).
 * Those entries carry the full metadata (context_length, architecture,
 * reasoning) but their `.id` is the variant, so a plain id lookup used to
 * miss and degrade the exposed entry to a bare `{ id, name }` stub — which is
 * what integrations (pi's models.json) project as missing context windows.
 */
describe("createModelService.getRoutstr21Models", () => {
  function makeStore() {
    const state: Record<string, unknown> = {
      baseUrlsList: [],
      setBaseUrlsList: () => {},
      disabledProviders: [],
      setDisabledProviders: () => {},
      manuallyDisabledProviders: [],
      manuallyEnabledProviders: [],
    };
    return { getState: () => state } as unknown as SdkStore;
  }

  function makeModelManager(
    routstr21Ids: string[],
    cached: Record<string, unknown[]>,
  ) {
    return {
      fetchRoutstr21Models: async () => routstr21Ids,
      getAllCachedModels: () => cached,
      getBaseUrls: () => Object.keys(cached),
      // Warm reads must stay cache-only; these only run when the cache is
      // empty and should never be reached in these tests.
      bootstrapProviders: async () => {
        throw new Error("unexpected bootstrap");
      },
      syncReviewedProvidersFromNostr: async () => null,
      fetchModels: async () => {
        throw new Error("unexpected fetchModels");
      },
    } as never;
  }

  it("resolves a routstr21 id served only under a mapped variant id, with full metadata", async () => {
    const variant = {
      id: "z-ai-glm-5-3-flash",
      alias_ids: ["glm-5-3-flash", "glm-5.3-flash"],
      name: "GLM 5.3 Flash",
      context_length: 1048576,
      architecture: { input_modalities: ["text", "image"] },
      sats_pricing: { completion: 1 },
    };
    const service = createModelService(
      makeModelManager(["glm-5.3-flash"], { "https://p.example/": [variant] }) as never,
      {} as never,
      makeStore(),
    );

    const models = await service.getRoutstr21Models();

    expect(models).toHaveLength(1);
    expect(models[0]!.id).toBe("glm-5.3-flash");
    expect(models[0]!.name).toBe("GLM 5.3 Flash");
    expect(models[0]!.context_length).toBe(1048576);
    expect((models[0] as Record<string, unknown>).architecture).toEqual({
      input_modalities: ["text", "image"],
    });
  });

  it("exposes the canonical id when the cheapest entry is a variant of a native model", async () => {
    // Two providers serve the same model; the cheaper one only knows it as
    // z-ai-glm-5-3. Aggregation folds them into one entry (the variant), and
    // the routstr21 id must still resolve to it.
    const native = {
      id: "glm-5.3",
      name: "Z.ai: GLM 5.3",
      context_length: 1310720,
      sats_pricing: { completion: 10 },
    };
    const variant = {
      id: "z-ai-glm-5-3",
      name: "GLM 5.3",
      context_length: 1310720,
      sats_pricing: { completion: 1 },
    };
    const service = createModelService(
      makeModelManager(["glm-5.3"], {
        "https://a.example/": [native],
        "https://b.example/": [variant],
      }) as never,
      {} as never,
      makeStore(),
    );

    const models = await service.getRoutstr21Models();

    expect(models).toHaveLength(1);
    expect(models[0]!.id).toBe("glm-5.3");
    expect(models[0]!.context_length).toBe(1310720);
  });

  it("keeps full metadata for models served under their native id", async () => {
    const native = {
      id: "kimi-k3",
      name: "Kimi K3",
      context_length: 1000000,
      sats_pricing: { completion: 1 },
    };
    const service = createModelService(
      makeModelManager(["kimi-k3"], { "https://p.example/": [native] }) as never,
      {} as never,
      makeStore(),
    );

    const models = await service.getRoutstr21Models();

    expect(models).toHaveLength(1);
    expect(models[0]!.id).toBe("kimi-k3");
    expect(models[0]!.name).toBe("Kimi K3");
    expect(models[0]!.context_length).toBe(1000000);
  });

  it("falls back to a bare stub for models no provider serves", async () => {
    const other = {
      id: "kimi-k3",
      name: "Kimi K3",
      context_length: 1000000,
      sats_pricing: { completion: 1 },
    };
    const service = createModelService(
      makeModelManager(["no-such-model"], { "https://p.example/": [other] }) as never,
      {} as never,
      makeStore(),
    );

    const models = await service.getRoutstr21Models();

    expect(models).toEqual([{ id: "no-such-model", name: "no-such-model" }]);
  });
});

/**
 * Aggregation folds every provider's copy of a model into one entry. Two nodes
 * serving the same id do not always describe it equally: a cheap node may
 * publish a bare entry with no reasoning and a conservative context window,
 * while other nodes publish the effort allowlist and the real limits. The
 * surviving entry is what every client integration projects (pi's
 * thinkingLevelMap, OpenCode variants, context windows), so the richer copy
 * must win — otherwise the cheapest node silently erases capabilities the
 * model has for every client.
 */
describe("createModelService catalog metadata richness", () => {
  function makeStore() {
    const state: Record<string, unknown> = {
      baseUrlsList: [],
      setBaseUrlsList: () => {},
      disabledProviders: [],
      setDisabledProviders: () => {},
      manuallyDisabledProviders: [],
      manuallyEnabledProviders: [],
    };
    return { getState: () => state } as unknown as SdkStore;
  }

  function makeModelManager(cached: Record<string, unknown[]>) {
    return {
      fetchRoutstr21Models: async () => ["gpt-6.3-astra"],
      getAllCachedModels: () => cached,
      getBaseUrls: () => Object.keys(cached),
      bootstrapProviders: async () => Object.keys(cached),
      syncReviewedProvidersFromNostr: async () => null,
      fetchModels: async () => Object.values(cached).flat(),
    } as never;
  }

  const richReasoning = {
    mandatory: true,
    default_enabled: true,
    supported_efforts: ["max", "xhigh", "high", "medium", "low"],
    default_effort: "medium",
  };

  it("prefers the copy that publishes reasoning over a cheaper bare one", async () => {
    // The astra shape measured on a live cache: the bare node is strictly
    // cheaper, so price-first aggregation erases the allowlist.
    const bare = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      context_length: 262144,
      top_provider: { context_length: 262144, max_completion_tokens: 128000 },
      sats_pricing: { prompt: 0.008869, completion: 0.044344 },
    };
    const rich = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      context_length: 1050000,
      top_provider: { context_length: 1050000, max_completion_tokens: 128000 },
      reasoning: richReasoning,
      sats_pricing: { prompt: 0.019201, completion: 0.096005 },
    };
    const service = createModelService(
      makeModelManager({
        "https://cheap.example/": [bare],
        "https://rich.example/": [rich],
      }),
      {} as never,
      makeStore(),
    );

    const models = await service.getRoutstr21Models();

    expect(models).toHaveLength(1);
    expect(models[0]!.context_length).toBe(1050000);
    expect((models[0] as Record<string, unknown>).reasoning).toEqual(richReasoning);
  });

  it("still picks the cheapest copy when both describe the model equally", async () => {
    const pricey = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      context_length: 1050000,
      top_provider: { context_length: 1050000, max_completion_tokens: 128000 },
      reasoning: richReasoning,
      sats_pricing: { prompt: 0.02, completion: 0.1 },
    };
    const cheap = {
      ...pricey,
      name: "Cheaper copy",
      sats_pricing: { prompt: 0.01, completion: 0.05 },
    };
    const service = createModelService(
      makeModelManager({
        "https://pricey.example/": [pricey],
        "https://cheap.example/": [cheap],
      }),
      {} as never,
      makeStore(),
    );

    const models = await service.getRoutstr21Models();

    expect(models[0]!.name).toBe("Cheaper copy");
  });

  it("prefers a published completion limit when reasoning is equal", async () => {
    const noLimit = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      context_length: 1050000,
      reasoning: richReasoning,
      sats_pricing: { prompt: 0.01, completion: 0.05 },
    };
    const withLimit = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      context_length: 1050000,
      top_provider: { context_length: 1050000, max_completion_tokens: 128000 },
      reasoning: richReasoning,
      sats_pricing: { prompt: 0.02, completion: 0.1 },
    };
    const service = createModelService(
      makeModelManager({
        "https://cheap.example/": [noLimit],
        "https://rich.example/": [withLimit],
      }),
      {} as never,
      makeStore(),
    );

    const models = await service.getRoutstr21Models();

    expect((models[0] as Record<string, unknown>).top_provider).toEqual({
      context_length: 1050000,
      max_completion_tokens: 128000,
    });
  });

  it("prefers the wider context window when reasoning and limits are equal", async () => {
    const small = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      context_length: 262144,
      top_provider: { context_length: 262144, max_completion_tokens: 128000 },
      reasoning: richReasoning,
      sats_pricing: { prompt: 0.01, completion: 0.05 },
    };
    const wide = {
      ...small,
      context_length: 1050000,
      top_provider: { context_length: 1050000, max_completion_tokens: 128000 },
      sats_pricing: { prompt: 0.02, completion: 0.1 },
    };
    const service = createModelService(
      makeModelManager({
        "https://small.example/": [small],
        "https://wide.example/": [wide],
      }),
      {} as never,
      makeStore(),
    );

    const models = await service.getRoutstr21Models();

    expect(models[0]!.context_length).toBe(1050000);
  });

  it("keeps reasoning-only (mandatory, no effort allowlist) below a full allowlist", async () => {
    const mandatoryOnly = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      context_length: 1050000,
      top_provider: { context_length: 1050000, max_completion_tokens: 128000 },
      reasoning: { mandatory: true },
      sats_pricing: { prompt: 0.01, completion: 0.05 },
    };
    const withAllowlist = {
      ...mandatoryOnly,
      reasoning: richReasoning,
      sats_pricing: { prompt: 0.02, completion: 0.1 },
    };
    const service = createModelService(
      makeModelManager({
        "https://mandatory.example/": [mandatoryOnly],
        "https://allowlist.example/": [withAllowlist],
      }),
      {} as never,
      makeStore(),
    );

    const models = await service.getRoutstr21Models();

    expect((models[0] as Record<string, unknown>).reasoning).toEqual(richReasoning);
  });

  it("applies the same richer-copy rule to the available catalog", async () => {
    const bare = {
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      context_length: 262144,
      top_provider: { context_length: 262144, max_completion_tokens: 128000 },
      sats_pricing: { prompt: 0.008869, completion: 0.044344 },
    };
    const rich = {
      ...bare,
      context_length: 1050000,
      top_provider: { context_length: 1050000, max_completion_tokens: 128000 },
      reasoning: richReasoning,
      sats_pricing: { prompt: 0.019201, completion: 0.096005 },
    };
    const service = createModelService(
      makeModelManager({
        "https://cheap.example/": [bare],
        "https://rich.example/": [rich],
      }),
      {} as never,
      makeStore(),
    );

    const models = await service.getAvailableModels();

    expect(models[0]!.context_length).toBe(1050000);
    expect((models[0] as Record<string, unknown>).reasoning).toEqual(richReasoning);
  });
});

/**
 * `getAvailableModels` backs `routstrd models --all`: the providers' whole
 * catalog, not just the curated routstr21 list. It must stay a view over the
 * same cache the curated list reads — a second aggregation would let the two
 * commands disagree about a model's price or metadata — and it must not add a
 * network pass of its own.
 */
describe("createModelService.getAvailableModels", () => {
  function makeStore(disabled: string[] = []) {
    const state: Record<string, unknown> = {
      baseUrlsList: [],
      setBaseUrlsList: () => {},
      disabledProviders: disabled,
      setDisabledProviders: () => {},
      manuallyDisabledProviders: [],
      manuallyEnabledProviders: [],
    };
    return { getState: () => state } as unknown as SdkStore;
  }

  function makeModelManager(
    routstr21Ids: string[],
    cached: Record<string, unknown[]>,
    calls: { fetchModels: number; bootstrap: number } = {
      fetchModels: 0,
      bootstrap: 0,
    },
  ) {
    return {
      manager: {
        fetchRoutstr21Models: async () => routstr21Ids,
        getAllCachedModels: () => cached,
        getBaseUrls: () => Object.keys(cached),
        bootstrapProviders: async () => {
          calls.bootstrap++;
          return Object.keys(cached);
        },
        syncReviewedProvidersFromNostr: async () => null,
        fetchModels: async () => {
          calls.fetchModels++;
          return Object.values(cached).flat();
        },
      } as never,
      calls,
    };
  }

  const curated = ["glm-5.3"].map((id) => ({
    id,
    name: "GLM 5.3",
    context_length: 1310720,
    sats_pricing: { completion: 10 },
  }));
  const unlisted = {
    id: "unlisted-model",
    name: "Unlisted",
    context_length: 8192,
    sats_pricing: { completion: 3 },
  };

  it("lists models no routstr21 entry covers, with full metadata", async () => {
    const { manager } = makeModelManager(["glm-5.3"], {
      "https://p.example/": [...curated, unlisted],
    });
    const service = createModelService(manager, {} as never, makeStore());

    const models = await service.getAvailableModels();
    const byId = new Map(models.map((model) => [model.id, model]));

    expect([...byId.keys()].sort()).toEqual(["glm-5.3", "unlisted-model"]);
    expect(byId.get("unlisted-model")).toMatchObject({
      id: "unlisted-model",
      name: "Unlisted",
      context_length: 8192,
    });
  });

  it("sorts by id, so the order does not depend on provider cache iteration", async () => {
    const { manager } = makeModelManager([], {
      "https://p.example/": [unlisted, ...curated],
    });
    const service = createModelService(manager, {} as never, makeStore());

    const models = await service.getAvailableModels();

    expect(models.map((model) => model.id)).toEqual([
      "glm-5.3",
      "unlisted-model",
    ]);
  });

  it("serves a warm cache without any provider fetch", async () => {
    const { manager, calls } = makeModelManager(["glm-5.3"], {
      "https://p.example/": [...curated, unlisted],
    });
    const service = createModelService(manager, {} as never, makeStore());

    await service.getAvailableModels();

    expect(calls.fetchModels).toBe(0);
    expect(calls.bootstrap).toBe(0);
  });

  it("shares the curated view's populated cache when the cache is cold", async () => {
    // A cold catalog read must populate rather than return an empty list, and
    // must reuse the single population pass instead of launching its own.
    const cached: Record<string, unknown[]> = {};
    const calls = { fetchModels: 0, bootstrap: 0 };
    const manager = {
      fetchRoutstr21Models: async () => ["glm-5.3"],
      getAllCachedModels: () => cached,
      getBaseUrls: () => ["https://p.example/"],
      bootstrapProviders: async () => {
        calls.bootstrap++;
        return ["https://p.example/"];
      },
      syncReviewedProvidersFromNostr: async () => null,
      fetchModels: async () => {
        calls.fetchModels++;
        cached["https://p.example/"] = [...curated, unlisted];
        return [...curated, unlisted];
      },
    } as never;
    const service = createModelService(manager, {} as never, makeStore());

    const models = await service.getAvailableModels();

    expect(models.map((model) => model.id).sort()).toEqual([
      "glm-5.3",
      "unlisted-model",
    ]);
    expect(calls.fetchModels).toBe(1);
    expect(calls.bootstrap).toBe(1);
  });

  it("uses the same warm-cost winner for both refreshed catalogs", async () => {
    const cheapCompletion = {
      ...curated[0]!,
      name: "Low completion rate",
      sats_pricing: { prompt: 100, completion: 1 },
    };
    const cheapWarmRequest = {
      ...curated[0]!,
      name: "Low warm cost",
      sats_pricing: { prompt: 1, completion: 2 },
    };
    const { manager, calls } = makeModelManager(["glm-5.3"], {
      "https://a.example/": [cheapCompletion],
      "https://b.example/": [cheapWarmRequest],
    });
    // The SDK returns its completion-price winner, not the warm-cost winner.
    const modelManager = {
      ...(manager as object),
      fetchModels: async () => {
        calls.fetchModels++;
        return [cheapCompletion];
      },
    };
    const service = createModelService(modelManager as never, {} as never, makeStore());
    const [curatedModels, availableModels] = await Promise.all([
      service.getRoutstr21Models(true),
      service.getAvailableModels(true),
    ]);

    expect(curatedModels).toEqual([cheapWarmRequest]);
    expect(availableModels).toEqual(curatedModels);
    expect(calls.fetchModels).toBe(1);
  });

  it("exposes a mapped variant under its canonical id, like the curated view", async () => {
    // Both commands must spell a model the same way: a variant id would be a
    // second name for a row the curated list already lists canonically.
    const variant = {
      id: "z-ai-glm-5-3-flash",
      name: "GLM 5.3 Flash",
      context_length: 1048576,
      sats_pricing: { completion: 1 },
    };
    const { manager } = makeModelManager([], {
      "https://p.example/": [variant],
    });
    const service = createModelService(manager, {} as never, makeStore());

    const models = await service.getAvailableModels();

    expect(models).toHaveLength(1);
    expect(models[0]!.id).toBe("glm-5.3-flash");
    expect(models[0]!.name).toBe("GLM 5.3 Flash");
  });

  it("keeps disabled providers out, like every other model-list read", async () => {
    const { manager } = makeModelManager([], {
      "https://ok.example/": curated,
      "https://bad.example/": [unlisted],
    });
    const service = createModelService(
      manager,
      {} as never,
      makeStore(["https://bad.example/"]),
    );

    const models = await service.getAvailableModels();

    expect(models.map((model) => model.id)).toEqual(["glm-5.3"]);
  });
});

/**
 * Finding #4: the SDK refuses to spend a mint a provider does not advertise,
 * so the daemon must actually populate the mint cache during bootstrap (and
 * refresh). `discoverMints` was previously never called, leaving
 * `getCachedMints()` empty and every provider "accepting all mints".
 */
describe("createModelService mint discovery wiring", () => {
  function makeStore() {
    const state: Record<string, unknown> = {
      baseUrlsList: [],
      setBaseUrlsList: () => {},
      disabledProviders: [],
      setDisabledProviders: () => {},
      manuallyDisabledProviders: [],
      manuallyEnabledProviders: [],
    };
    return { store: { getState: () => state } as unknown as SdkStore };
  }

  it("discovers mints for every bootstrapped provider", async () => {
    const providers = ["https://a.example/", "https://b.example/"];
    const modelManager = {
      bootstrapProviders: async () => providers,
      syncReviewedProvidersFromNostr: async () => [],
    } as never;
    const discoverCalls: string[][] = [];
    const mintDiscovery = {
      discoverMints: async (urls: string[]) => {
        discoverCalls.push(urls);
        return { mintsFromProviders: {}, infoFromProviders: {} };
      },
    } as never;

    const service = createModelService(
      modelManager as never,
      {} as never,
      makeStore().store,
      mintDiscovery as never,
    );
    await service.ensureProvidersBootstrapped();

    expect(discoverCalls).toEqual([providers]);
  });

  it("does not fail bootstrap when mint discovery throws", async () => {
    const modelManager = {
      bootstrapProviders: async () => ["https://a.example/"],
      syncReviewedProvidersFromNostr: async () => [],
    } as never;
    const mintDiscovery = {
      discoverMints: async () => {
        throw new Error("mint discovery boom");
      },
    } as never;

    const service = createModelService(
      modelManager as never,
      {} as never,
      makeStore().store,
      mintDiscovery as never,
    );

    await expect(service.ensureProvidersBootstrapped()).resolves.toBeUndefined();
  });

  it("does not await an outstanding mint discovery pass or duplicate it", async () => {
    let resolveDiscovery!: () => void;
    const pending = new Promise<void>((resolve) => { resolveDiscovery = resolve; });
    let calls = 0;
    const modelManager = {
      bootstrapProviders: async () => ["https://a.example/"],
      syncReviewedProvidersFromNostr: async () => [],
    } as never;
    const discovery = {
      discoverMints: () => { calls++; return pending; },
    } as never;
    const service = createModelService(modelManager, {} as never, makeStore().store, discovery);
    try {
      await Promise.race([
        service.ensureProvidersBootstrapped(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("bootstrap blocked on mint discovery")), 100)),
      ]);
      await service.ensureProvidersBootstrapped();
      expect(calls).toBe(1);
    } finally {
      resolveDiscovery();
    }
  });

});

describe("model population single-flight", () => {
  const provider = "https://p.example/";
  const model = { id: "m", name: "Model", sats_pricing: { completion: 1 } };
  function fixture(ids = ["m"]) {
    let cached: Record<string, typeof model[]> = {};
    const calls: boolean[] = [];
    const idCalls: boolean[] = [];
    let release!: (models: typeof model[]) => void;
    let reject!: (error: Error) => void;
    let gate = new Promise<typeof model[]>((resolve, fail) => { release = resolve; reject = fail; });
    const state = {
      baseUrlsList: [provider], disabledProviders: [],
      manuallyDisabledProviders: [], manuallyEnabledProviders: [],
      setBaseUrlsList: () => {}, setDisabledProviders: () => {},
    };
    const manager = {
      bootstrapProviders: async () => [provider],
      syncReviewedProvidersFromNostr: async () => [],
      getBaseUrls: () => [provider],
      getAllCachedModels: () => cached,
      fetchRoutstr21Models: async (force: boolean) => { idCalls.push(force); return ids; },
      fetchModels: async (_urls: string[], force: boolean) => { calls.push(force); return gate; },
    };
    return {
      service: createModelService(manager as never, {} as never, { getState: () => state } as unknown as SdkStore),
      calls, idCalls,
      release: (models = [model]) => {
        cached = { [provider]: models };
        release(models);
      },
      reject: () => reject(new Error("failed pass")),
      warm: (models = [model]) => { cached = { [provider]: models }; },
      next: () => { gate = new Promise((resolve, fail) => { release = resolve; reject = fail; }); },
    };
  }
  // Flush bootstrap and the curated-ID prefetch without real network/timeouts.
  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

  it("coalesces cold readers and a forced refresh into one population pass", async () => {
    const f = fixture();
    const readers = [f.service.getRoutstr21Models(), f.service.getRoutstr21Models(), f.service.getRoutstr21Models(true)];
    await flush();
    expect(f.calls).toEqual([false]);
    expect(f.idCalls).toEqual([false]);
    f.release();
    const results = await Promise.all(readers);
    expect(results.map(r => r[0]!.name)).toEqual(["Model", "Model", "Model"]);
  });

  it("joins a forced population pass but leaves warm reads cache-only", async () => {
    const f = fixture();
    f.warm();
    const forced = f.service.getRoutstr21Models(true);
    const cold = f.service.getRoutstr21Models();
    await flush();
    expect(f.calls).toEqual([true]);
    f.warm();
    expect((await f.service.getRoutstr21Models())[0]!.name).toBe("Model");
    expect(f.calls).toEqual([true]);
    f.release();
    await Promise.all([forced, cold]);
    f.next();
    const next = f.service.getRoutstr21Models(true);
    await flush();
    expect(f.calls).toEqual([true, true]);
    f.release();
    await next;
  });

  it("joins a cold pass after incremental cache publication instead of exposing pending models as stubs", async () => {
    const f = fixture(["m", "pending"]);
    const first = f.service.getRoutstr21Models();
    await flush();
    f.warm(); // SDK publishes provider A before provider B has answered.
    let curatedSettled = false;
    let availableSettled = false;
    const second = f.service.getRoutstr21Models().then(models => { curatedSettled = true; return models; });
    const catalog = f.service.getAvailableModels().then(models => { availableSettled = true; return models; });
    await flush();
    expect(curatedSettled).toBe(false);
    expect(availableSettled).toBe(false);
    expect(f.calls).toEqual([false]);
    const pending = { ...model, id: "pending", name: "Pending provider metadata" };
    f.release([model, pending]);
    for (const result of await Promise.all([first, second])) {
      expect(result[1]!.name).toBe("Pending provider metadata");
    }
    expect(await catalog).toEqual([model, pending]);
  });

  for (const freshness of ["fresh", "expired"]) {
    it(`startup delegates ${freshness} cached payloads to SDK TTL checks without forcing`, async () => {
      const f = fixture();
      f.warm();
      const background = f.service.getRoutstr21Models(false, true);
      await flush();
      expect(f.calls).toEqual([false]);
      expect(f.idCalls).toEqual([false]);
      // A regular warm read remains independent even while startup checks TTL.
      expect((await f.service.getRoutstr21Models())[0]!.name).toBe("Model");
      expect(f.calls).toEqual([false]);
      f.release([{ ...model, name: freshness === "expired" ? "Refreshed" : "Model" }]);
      expect((await background)[0]!.name).toBe(freshness === "expired" ? "Refreshed" : "Model");
    });
  }

  it("clears a failed pass so the next request can retry", async () => {
    const f = fixture();
    const first = f.service.getRoutstr21Models().catch(error => error);
    await flush();
    f.reject();
    expect((await first).message).toBe("failed pass");
    f.next();
    const retry = f.service.getRoutstr21Models();
    await flush();
    expect(f.calls).toEqual([false, false]);
    f.release();
    expect(await retry).toHaveLength(1);
  });
});

/**
 * `getModelPaths` is the `routstrd models -m <id> --paths` inventory: every
 * enabled node that serves the model, with its advertised upstream routes.
 *
 * Automatic candidates must follow the SDK's policy ranking; other rows are
 * inventory, not a prediction of unpinned provider routing. Nodes it cannot cover
 * (cooldown, no paths, failed lookup) are reported instead of vanishing.
 */
describe("createModelService.getModelPaths", () => {
  const MODEL_ID = "deepseek-v4.1-flash";
  const PIN_DEEPSEEK =
    "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=deepseek";
  const PIN_FIREWORKS =
    "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=fireworks";
  const CHEAP_DECART =
    "url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&model-id=deepseek-v4.1-flash&endpoint=decart%2Ffp4";
  const VENICE_ALIAS =
    "url=https%3A%2F%2Fapi.venice.ai%2Fapi%2Fv1&model-id=deepseek-v4-1-flash";

  const catalogModel = (overrides: Record<string, unknown> = {}) => ({
    id: MODEL_ID,
    name: "DeepSeek V4.1 Flash",
    description: "flashy",
    context_length: 1_000_000,
    sats_pricing: {
      prompt: 0.0002,
      completion: 0.0008,
      request: 0,
      max_cost: 0,
      input_cache_read: 0.00002,
      input_cache_write: 0,
    },
    ...overrides,
  });

  const nodePaths = (
    paths: Array<{ path: string; model?: unknown }>,
    id: string = MODEL_ID,
    aliasIds: string[] = [],
  ) => ({ data: [{ id, paths, alias_ids: aliasIds }], updatedAt: null });

  const priced = (prompt: number, completion: number) => ({
    sats_pricing: { prompt, completion, request: 0, max_cost: 0 },
  });

  function makeService(options: {
    cached: Record<string, unknown[]>;
    disabled?: string[];
    cooledNodes?: string[];
    cooledPaths?: string[];
    fetchNodeModelPaths: (baseUrl: string) => unknown;
    mappings?: Record<string, string>;
    whitelist?: Record<string, unknown>;
    ranking?: Array<{ baseUrl: string; selector: string }>;
  }) {
    const state: Record<string, unknown> = {
      baseUrlsList: Object.keys(options.cached),
      setBaseUrlsList: () => {},
      disabledProviders: options.disabled ?? [],
      setDisabledProviders: () => {},
      manuallyDisabledProviders: [],
      manuallyEnabledProviders: [],
    };
    const cooledNodes = new Set(options.cooledNodes ?? []);
    const cooledPaths = new Set(options.cooledPaths ?? []);
    const service = createModelService(
      {
        bootstrapProviders: async () => Object.keys(options.cached),
        syncReviewedProvidersFromNostr: async () => null,
        getAllCachedModels: () => options.cached,
        getBaseUrls: () => Object.keys(options.cached),
        getModelIdMappings: () => options.mappings ?? {},
        getModelPathWhitelist: () => options.whitelist ?? {},
      } as never,
      {
        getModelPathProviderRanking: async () => options.ranking ?? [],
        isOnCooldown: (baseUrl: string, _modelId?: string, path?: string) =>
          cooledNodes.has(baseUrl) ||
          (path !== undefined && cooledPaths.has(`${baseUrl}|${path}`)),
      } as never,
      { getState: () => state } as never,
      undefined,
      {
        fetchNodeModelPaths: (async (baseUrl: string) =>
          options.fetchNodeModelPaths(baseUrl)) as never,
      },
    );
    return service;
  }

  it("ranks inventory by cheapest route when automatic routing is off", async () => {
    const service = makeService({
      cached: {
        "https://a.example/": [catalogModel()],
        "https://b.example/": [catalogModel()],
      },
      fetchNodeModelPaths: (baseUrl) =>
        baseUrl === "https://b.example/"
          ? nodePaths([{ path: PIN_FIREWORKS, model: priced(0.0004, 0.0005) }])
          : nodePaths([
              // Expensive on the warm basket: 100k*0.0005 + 2k*0.002 = 54
              // sats, where b.example/'s pinned route costs 41.
              { path: PIN_DEEPSEEK, model: priced(0.0005, 0.002) },
              // With automatic routing off, this cheap inventory route
              // supplies a.example/'s displayed cost (10.2 sats).
              { path: CHEAP_DECART, model: priced(0.0001, 0.0001) },
            ]),
    });

    const output = (await service.getModelPaths(MODEL_ID))!;

    expect(output.nodes.map((node) => node.baseUrl)).toEqual([
      "https://a.example/",
      "https://b.example/",
    ]);
    expect(output.nodes[0]!.rankCost).toBeCloseTo(10.2, 6);
    expect(output.nodes[0]!.rankedOnPin).toBe(false);
    expect(output.nodes.every(node => node.routes.every(route => !route.pinned))).toBe(true);
    expect(output.name).toBe("DeepSeek V4.1 Flash");
    expect(output.skipped).toEqual([]);
  });

  it("uses SDK candidate order and identity, retaining non-policy and disabled inventory", async () => {
    const cached = Object.fromEntries(["a", "b", "outside", "off"].map(name =>
      [`https://${name}.example/`, [catalogModel()]]));
    const service = makeService({
      cached, disabled: ["https://off.example/"],
      whitelist: { [MODEL_ID]: { routes: [{ url: "https://openrouter.ai/api/v1" }] } },
      // SDK tie breaks may prefer b even if URL/price inventory ordering prefers a.
      ranking: [
        { baseUrl: "https://b.example/", selector: PIN_FIREWORKS },
        { baseUrl: "https://a.example/", selector: PIN_FIREWORKS },
        { baseUrl: "https://a.example/", selector: PIN_DEEPSEEK },
      ],
      fetchNodeModelPaths: () => nodePaths([
        { path: PIN_DEEPSEEK, model: priced(0.005, 0.002) },
        { path: PIN_FIREWORKS, model: priced(0.0004, 0.0005) },
        { path: CHEAP_DECART, model: priced(0.0001, 0.0001) },
      ]),
    });
    const enabled = (await service.getModelPaths(MODEL_ID, false, true, true))!;
    expect(enabled.nodes.map(node => node.baseUrl)).toEqual([
      "https://b.example/", "https://a.example/", "https://off.example/", "https://outside.example/",
    ]);
    expect(enabled.nodes.flatMap(node => node.routes.filter(route => route.pinned).map(route =>
      [node.baseUrl, route.path]))).toEqual([
      ["https://b.example/", PIN_FIREWORKS], ["https://a.example/", PIN_FIREWORKS],
    ]);
    expect(enabled.nodes[0]!.rankCost).toBeCloseTo(41, 6);
    expect(enabled.nodes.find(node => node.disabled)!.routes.every(route => !route.pinned)).toBe(true);
    const off = (await service.getModelPaths(MODEL_ID, false, true, false))!;
    expect(off.nodes.every(node => node.routes.every(route => !route.pinned))).toBe(true);
    const onAgain = (await service.getModelPaths(MODEL_ID, false, false, true))!;
    expect(onAgain.nodes[0]!.routes.find(route => route.pinned)!.path).toBe(PIN_FIREWORKS);
  });

  it("keeps inventory unpinned for an empty SDK ranking or policy kill switch", async () => {
    for (const whitelist of [{}, { [MODEL_ID]: { routes: [{ url: "https://openrouter.ai/api/v1" }] } }]) {
      const service = makeService({
        cached: { "https://a.example/": [catalogModel()] }, whitelist,
        fetchNodeModelPaths: () => nodePaths([{ path: PIN_DEEPSEEK, model: priced(0.001, 0.002) }]),
      });
      expect((await service.getModelPaths(MODEL_ID, false, false, true))!.nodes[0]!.routes[0]!.pinned).toBe(false);
    }
  });

  it("falls back to the model-level price and metadata for path-less per-route metadata", async () => {
    const service = makeService({
      cached: { "https://a.example/": [catalogModel()] },
      fetchNodeModelPaths: () => nodePaths([{ path: PIN_DEEPSEEK }]),
    });

    const route = (await service.getModelPaths(MODEL_ID))!.nodes[0]!.routes[0]!;

    expect(route.pricingSource).toBe("model");
    expect(route.pricing).toEqual({
      prompt: 0.0002,
      completion: 0.0008,
      request: 0,
      max_cost: 0,
      // The fallback carries the node's advertised cache rates too; a rate it
      // did not announce stays 0 (rendered as "-"), never a fake discount.
      input_cache_read: 0.00002,
      input_cache_write: 0,
    });
    expect(route.contextLength).toBe(1_000_000);
    expect(route.pinned).toBe(false);
  });

  it("dedupes a route advertised under two spellings but keeps a different upstream model-id", async () => {
    const service = makeService({
      cached: { "https://a.example/": [catalogModel()] },
      fetchNodeModelPaths: () =>
        nodePaths(
          [
            { path: PIN_DEEPSEEK, model: priced(0.0002, 0.0015) },
            { path: VENICE_ALIAS, model: priced(0.0005, 0.0018) },
          ],
          MODEL_ID,
          ["deepseek-v4-1-flash"],
        ),
    });

    const routes = (await service.getModelPaths(MODEL_ID))!.nodes[0]!.routes;

    expect(routes).toHaveLength(2);
    const venice = routes.find((route) => route.upstream.includes("venice"))!;
    expect(venice.endpoint).toBeNull();
    expect(venice.modelId).toBe("deepseek-v4-1-flash");
    expect(routes.find((route) => route.path === PIN_DEEPSEEK)!.modelId).toBe(
      MODEL_ID,
    );
  });

  it("marks no pinned route for a model the SDK does not auto-pin", async () => {
    // venice/api.ppq.ai are whitelisted upstreams, but the whitelist only
    // governs the auto-pinned model: claiming a pin for glm-5.3 would describe
    // failover routing that never happens.
    const service = makeService({
      cached: { "https://a.example/": [{ ...catalogModel(), id: "glm-5.3" }] },
      fetchNodeModelPaths: () =>
        nodePaths([{ path: VENICE_ALIAS, model: priced(0.0005, 0.0018) }], "glm-5.3"),
    });

    const node = (await service.getModelPaths("glm-5.3", false, false, true))!.nodes[0]!;

    expect(node.routes[0]!.pinned).toBe(false);
    expect(node.rankedOnPin).toBe(false);
    // 100k*0.0005 + 2k*0.0018 = 53.6 sats for one warm request.
    expect(node.rankCost).toBeCloseTo(53.6, 6);
  });

  it("reports nodes it could not cover instead of dropping them silently", async () => {
    const service = makeService({
      cached: {
        "https://disabled.example/": [catalogModel()],
        "https://cooled.example/": [catalogModel()],
        "https://legacy.example/": [catalogModel()],
        "https://broken.example/": [catalogModel()],
        "https://other.example/": [{ ...catalogModel(), id: "glm-5.3" }],
      },
      disabled: ["https://disabled.example/"],
      cooledNodes: ["https://cooled.example/"],
      fetchNodeModelPaths: (baseUrl) => {
        if (baseUrl === "https://legacy.example/") return nodePaths([]);
        if (baseUrl === "https://broken.example/") return null;
        return nodePaths([{ path: PIN_DEEPSEEK, model: priced(0.0002, 0.0015) }]);
      },
    });

    const output = (await service.getModelPaths(MODEL_ID))!;

    expect(output.nodes).toEqual([]);
    expect(output.skipped).toEqual([
      { baseUrl: "https://broken.example/", reason: "model-path lookup failed" },
      { baseUrl: "https://cooled.example/", reason: "on cooldown" },
      { baseUrl: "https://legacy.example/", reason: "no model paths advertised" },
    ]);
    // A disabled node is never probed, and `other.example/` serves a
    // different model.
    expect(output.nodes).toEqual([]);
  });

  it("includes a disabled node, marked, when includeDisabled asks for it", async () => {
    const probed: string[] = [];
    const service = makeService({
      cached: {
        "https://off.example/": [catalogModel()],
        "https://on.example/": [catalogModel()],
      },
      disabled: ["https://off.example/"],
      fetchNodeModelPaths: (baseUrl) => {
        probed.push(baseUrl);
        return nodePaths([{ path: PIN_DEEPSEEK, model: priced(0.0002, 0.0015) }]);
      },
    });

    const hidden = (await service.getModelPaths(MODEL_ID))!;
    expect(probed).toEqual(["https://on.example/"]);
    expect(hidden.nodes.map((node) => node.baseUrl)).toEqual([
      "https://on.example/",
    ]);
    // An enabled node's payload does not grow a flag for a view it is not in.
    expect(hidden.nodes[0]!.disabled).toBeUndefined();

    probed.length = 0;
    const shown = (await service.getModelPaths(MODEL_ID, false, true))!;
    expect(probed.sort()).toEqual([
      "https://off.example/",
      "https://on.example/",
    ]);
    // With automatic routing off, disabled inventory keeps warm-cost order.
    expect(shown.nodes.map((node) => [node.baseUrl, node.disabled === true])).toEqual([
      ["https://off.example/", true],
      ["https://on.example/", false],
    ]);
    expect(shown.nodes[0]!.routes).toHaveLength(1);
    // 100k prompt (no cache rate advertised, so the whole prompt bills at the
    // prompt rate) + 2k completion: 20 + 3 = 23 sats for one warm request.
    expect(shown.nodes[0]!.rankCost).toBeCloseTo(23, 6);
    expect(shown.skipped).toEqual([]);
  });

  it("still reports a disabled node's real failures under skipped", async () => {
    const service = makeService({
      cached: { "https://off.example/": [catalogModel()] },
      disabled: ["https://off.example/"],
      fetchNodeModelPaths: () => null,
    });

    const output = (await service.getModelPaths(MODEL_ID, false, true))!;

    expect(output.nodes).toEqual([]);
    expect(output.skipped).toEqual([
      { baseUrl: "https://off.example/", reason: "model-path lookup failed" },
    ]);
  });

  it("lists a node whose routes are all on path-scoped cooldown, without a rank", async () => {
    const service = makeService({
      cached: { "https://a.example/": [catalogModel()] },
      cooledPaths: [`https://a.example/|${PIN_DEEPSEEK}`],
      fetchNodeModelPaths: () =>
        nodePaths([{ path: PIN_DEEPSEEK, model: priced(0.0002, 0.0015) }]),
    });

    const node = (await service.getModelPaths(MODEL_ID))!.nodes[0]!;

    expect(node.routes[0]!.onCooldown).toBe(true);
    expect(node.routes[0]!.pinned).toBe(false);
    expect(node.rankCost).toBeNull();
    expect(node.rankedOnPin).toBe(false);
  });

  it("returns null when no node serves the model", async () => {
    const service = makeService({
      cached: { "https://a.example/": [{ ...catalogModel(), id: "glm-5.3" }] },
      fetchNodeModelPaths: () => nodePaths([{ path: PIN_DEEPSEEK }]),
    });

    expect(await service.getModelPaths(MODEL_ID)).toBeNull();
  });
});

/**
 * `/model-paths/policy` answers "which tier supplied this model's list?"
 *
 * The two tiers can hold policy for different models at once (identity
 * precedence is per model key), so the answer must be a lookup in each tier for
 * the requested model — not "which event was accepted last". Getting this wrong
 * makes a model that fell back to the advertiser read as `local`.
 */
describe("createModelService local model-path policy", () => {
  const MODEL_ID = "deepseek-v4.1-flash-1017";
  const OTHER_MODEL_ID = "glm-5.3";
  const localPolicy = { routes: [{ url: "https://local.example/v1" }] };
  const nostrPolicy = { routes: [{ url: "https://advertiser.example/v1" }] };

  function makeService(options: {
    identityPubkey?: string;
    whitelist?: Record<string, unknown>;
    local?: Record<string, unknown>;
    failOnSign?: Error;
  } = {}) {
    const writes: Array<{
      entries: Record<string, unknown>;
      options: { merge?: boolean; remove?: readonly string[] } | undefined;
    }> = [];
    // Mirrors the SDK's tier attribution: the local document decides per key,
    // an opt-out shadows the advertiser without producing a policy, and
    // without an identity there is no local tier at all.
    const localDocument = () => (options.identityPubkey ? options.local ?? {} : {});
    const entryFor = (document: Record<string, unknown>, id: string) =>
      Object.hasOwn(document, id) ? document[id] : undefined;
    const sourceFor = (id: string) => {
      const local = entryFor(localDocument(), id);
      if (local) return (local as { unpinned?: boolean }).unpinned === true ? "unpinned" : "local";
      const advertised = entryFor(options.whitelist ?? {}, id);
      if (!advertised) return "none";
      return (advertised as { unpinned?: boolean }).unpinned === true ? "none" : "nostr";
    };
    const service = createModelService(
      {
        getModelIdMappings: () => ({}),
        getModelPathWhitelist: () => options.whitelist ?? {},
        getIdentityPubkey: () => options.identityPubkey,
        getLocalModelPathWhitelist: () => localDocument(),
        getLocalModelPathDocument: () => localDocument(),
        getModelPathPolicySource: (id: string) => sourceFor(id),
        setModelPathWhitelistFromIdentity: async (
          entries: Record<string, unknown>,
          writeOptions?: { merge?: boolean; remove?: readonly string[] },
        ) => {
          if (options.failOnSign) throw options.failOnSign;
          writes.push({ entries, options: writeOptions });
          return entries;
        },
      } as never,
      {} as never,
      {} as never,
    );
    return { service, writes };
  }

  it("reports no policy when neither tier covers the model", () => {
    const { service } = makeService({
      identityPubkey: "abc",
      whitelist: { [OTHER_MODEL_ID]: nostrPolicy },
      local: { [OTHER_MODEL_ID]: localPolicy },
    });

    expect(service.getModelPathPolicySource(MODEL_ID)).toEqual({
      source: "none",
      policy: undefined,
    });
  });

  it("attributes a policy to the advertiser when only the configured author has one", () => {
    const { service } = makeService({
      identityPubkey: "abc",
      whitelist: { [MODEL_ID]: nostrPolicy },
      local: {},
    });

    expect(service.getModelPathPolicySource(MODEL_ID)).toEqual({
      source: "nostr",
      policy: { routes: [{ url: "https://advertiser.example/v1" }] },
    });
  });

  it("attributes a policy to the local tier when the identity authored it", () => {
    const { service } = makeService({
      identityPubkey: "abc",
      // The local tier wins per model key, so the effective view carries it too.
      whitelist: { [MODEL_ID]: localPolicy },
      local: { [MODEL_ID]: localPolicy },
    });

    expect(service.getModelPathPolicySource(MODEL_ID)).toEqual({
      source: "local",
      policy: { routes: [{ url: "https://local.example/v1" }] },
    });
  });

  it("does not call a policy local when the local tier covers a different model", () => {
    const { service } = makeService({
      identityPubkey: "abc",
      whitelist: { [MODEL_ID]: nostrPolicy, [OTHER_MODEL_ID]: localPolicy },
      local: { [OTHER_MODEL_ID]: localPolicy },
    });

    expect(service.getModelPathPolicySource(MODEL_ID).source).toBe("nostr");
    expect(service.getModelPathPolicySource(OTHER_MODEL_ID).source).toBe("local");
  });

  it("never reports a local tier without an identity", () => {
    const { service } = makeService({
      whitelist: { [MODEL_ID]: nostrPolicy },
      // A stale local document after the nsec is removed must not be credited.
      local: { [MODEL_ID]: localPolicy },
    });

    expect(service.getModelPathPolicySource(MODEL_ID).source).toBe("nostr");
  });

  it("passes a valid local document to the SDK to sign and store", async () => {
    const { service, writes } = makeService({ identityPubkey: "abc" });

    await service.setLocalModelPaths({ [MODEL_ID]: localPolicy });

    expect(writes).toEqual([{ entries: { [MODEL_ID]: localPolicy }, options: {} }]);
  });

  it("clears the local tier with an empty document without pretending it is policy", async () => {
    const { service, writes } = makeService({ identityPubkey: "abc" });

    await service.setLocalModelPaths({});

    // `{}` is "no local document", not "a document that authorizes nothing";
    // the SDK removes the stored event so the advertiser applies again.
    expect(writes).toEqual([{ entries: {}, options: {} }]);
  });

  it("rejects an invalid document before it reaches the signer", async () => {
    const { service, writes } = makeService({ identityPubkey: "abc" });

    await expect(
      service.setLocalModelPaths({ [MODEL_ID]: { routes: [] } } as never),
    ).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  it("passes per-model merge and removal through to the SDK", async () => {
    const { service, writes } = makeService({ identityPubkey: "abc" });

    await service.setLocalModelPaths(
      { [MODEL_ID]: localPolicy },
      { merge: true, remove: [OTHER_MODEL_ID] },
    );

    expect(writes).toEqual([
      {
        entries: { [MODEL_ID]: localPolicy },
        options: { merge: true, remove: [OTHER_MODEL_ID] },
      },
    ]);
  });

  it("reports an opt-out as its own tier, distinct from no policy", () => {
    const { service } = makeService({
      identityPubkey: "abc",
      whitelist: {},
      local: { [MODEL_ID]: { unpinned: true } },
    });

    // The opt-out is local state, not a policy with no routes: routing treats
    // both as unpinned, but only one is an operator decision.
    expect(service.getModelPathPolicySource(MODEL_ID)).toEqual({
      source: "unpinned",
      policy: undefined,
    });
  });
});

/**
 * `GET /models/:id/providers` is the CLI's pricing table, so it must carry the
 * rates the router ranks on *and* say where each cache rate came from: the SDK
 * fills a cache rate the node never announced with the prompt rate, and a
 * display that presents that fill as a cache price claims a discount the node
 * does not offer.
 */
describe("createModelService.getModelProviders", () => {
  const MODEL_ID = "deepseek-v4.1-flash-1017";

  const catalogModel = () => ({
    id: MODEL_ID,
    name: "DeepSeek V4.1 Flash 1017",
    description: "deepseek via ccm",
    context_length: 1_048_576,
    sats_pricing: { prompt: 0.0002, completion: 0.0008, max_cost: 446 },
  });

  const entry = (
    baseUrl: string,
    rates: {
      prompt?: number;
      completion?: number;
      cacheRead?: number;
      cacheWrite?: number;
      cacheReadSource?: "advertised" | "prompt";
      cacheWriteSource?: "advertised" | "prompt";
    },
  ) => ({
    baseUrl,
    model: catalogModel(),
    cost: 1,
    rates: {
      prompt: rates.prompt ?? 0.0002,
      completion: rates.completion ?? 0.0008,
      request: 0.001,
      cacheRead: rates.cacheRead ?? 0.0002,
      cacheWrite: rates.cacheWrite ?? 0.0002,
      cacheReadSource: rates.cacheReadSource ?? "prompt",
      cacheWriteSource: rates.cacheWriteSource ?? "prompt",
    },
    breakdown: {},
    basket: {},
  });

  function makeService(
    ranking: unknown[],
    disabled: string[] = [],
    // The SDK caches a provider's models whether or not routing includes it,
    // which is what lets metadata resolve for a model only disabled nodes
    // serve.
    cached: Record<string, unknown[]> = {
      "https://a.example/": [catalogModel()],
    },
  ) {
    const state: Record<string, unknown> = {
      baseUrlsList: ranking.map((e) => (e as { baseUrl: string }).baseUrl),
      setBaseUrlsList: () => {},
      disabledProviders: disabled,
      setDisabledProviders: () => {},
      manuallyDisabledProviders: [],
      manuallyEnabledProviders: [],
    };
    return createModelService(
      {
        bootstrapProviders: async () => state.baseUrlsList,
        syncReviewedProvidersFromNostr: async () => null,
        getAllCachedModels: () => cached,
        getBaseUrls: () => Object.keys(cached),
        getModelIdMappings: () => ({}),
      } as never,
      { getProviderPriceRankingForModel: () => ranking } as never,
      { getState: () => state } as never,
    );
  }

  it("exposes the SDK rates with cache provenance and the store's disabled flag", async () => {
    const service = makeService(
      [
        entry("https://a.example/", {
          prompt: 0.0003,
          completion: 0.0009,
          cacheRead: 0.00005,
          cacheReadSource: "advertised",
        }),
        entry("https://b.example/", { cacheRead: 0.0002 }),
      ],
      ["https://b.example/"],
    );

    // `includeDisabled`: the CLI's --all, which is what shows a disabled
    // node's row.
    const output = await service.getModelProviders(MODEL_ID, true);

    expect(output?.id).toBe(MODEL_ID);
    expect(output?.name).toBe("DeepSeek V4.1 Flash 1017");
    expect(output?.hiddenProviders).toBe(0);
    expect(output?.providers).toEqual([
      {
        baseUrl: "https://a.example/",
        disabled: false,
        pricing: {
          prompt: 0.0003,
          completion: 0.0009,
          request: 0.001,
          max_cost: 446,
          cache: {
            read: 0.00005,
            write: 0.0002,
            readAdvertised: true,
            writeAdvertised: false,
          },
        },
      },
      {
        baseUrl: "https://b.example/",
        disabled: true,
        pricing: {
          prompt: 0.0002,
          completion: 0.0008,
          request: 0.001,
          max_cost: 446,
          cache: {
            // The SDK filled this from the prompt rate; it must not read as
            // an advertised cache price.
            read: 0.0002,
            write: 0.0002,
            readAdvertised: false,
            writeAdvertised: false,
          },
        },
      },
    ]);
  });

  it("hides disabled nodes by default and counts them", async () => {
    const service = makeService(
      [
        entry("https://a.example/", {}),
        entry("https://off.example/", {}),
        entry("https://b.example/", {}),
      ],
      ["https://off.example/"],
    );

    const output = await service.getModelProviders(MODEL_ID);

    // Routing skips `off.example/`, so its price is not one a request can
    // get: the default table lists only the nodes a request can use, in the
    // SDK's ranking order.
    expect(output?.providers.map((provider) => provider.baseUrl)).toEqual([
      "https://a.example/",
      "https://b.example/",
    ]);
    expect(output?.hiddenProviders).toBe(1);
  });

  it("returns the model with no providers when only disabled nodes serve it", async () => {
    // Not null: the CLI turns null into "Model not found" + exit 1, which
    // would be a lie about a model that exists and is merely unroutable.
    const service = makeService(
      [
        entry("https://off-a.example/", {}),
        entry("https://off-b.example/", {}),
      ],
      ["https://off-a.example/", "https://off-b.example/"],
      {
        "https://off-a.example/": [catalogModel()],
        "https://off-b.example/": [catalogModel()],
      },
    );

    const output = await service.getModelProviders(MODEL_ID);

    expect(output).not.toBeNull();
    expect(output?.id).toBe(MODEL_ID);
    // Metadata still resolves, so the CLI can name the model it is refusing.
    expect(output?.name).toBe("DeepSeek V4.1 Flash 1017");
    expect(output?.providers).toEqual([]);
    expect(output?.hiddenProviders).toBe(2);
  });

  it("returns null when no node serves the model", async () => {
    expect(await makeService([]).getModelProviders(MODEL_ID)).toBeNull();
  });
});

/** Use the installed SDK, with only provider HTTP payloads mocked. */
describe("model-path display agrees with installed SDK routing", () => {
  it("uses SDK-selected pricing when alias and canonical entries contest one selector", async () => {
    const id = "display-conflicting-canonical", alias = "display-conflicting-alias";
    const baseUrl = "https://display-conflicting.example/";
    const path = new URLSearchParams({ url: "https://upstream.example/v1", "model-id": id }).toString();
    const canonicalPricing = { prompt: 0.0001, completion: 0.0001, request: 0, max_cost: 0 };
    const aliasPricing = { prompt: 0.01, completion: 0.01, request: 0, max_cost: 0 };
    const cached = { [baseUrl]: [{ id, sats_pricing: canonicalPricing }] };
    const mappings = { [alias]: id };
    const whitelist = { [id]: { nodes: [baseUrl], routes: [{ url: "https://upstream.example/v1" }] } };
    const manager = new ProviderManager({
      getCachedModels: () => cached, getModelIdMappings: () => mappings,
      getModelPathWhitelist: () => whitelist, getDisabledProviders: () => [],
      getCachedMints: () => ({}), getCachedProviderInfo: () => ({}), getBaseUrlsList: () => [baseUrl],
    } as never);
    const originalFetch = globalThis.fetch;
    clearModelPathsCache();
    globalThis.fetch = (async () => Response.json({ data: [
      { id: alias, paths: [{ path, model: { sats_pricing: aliasPricing, context_length: 4000, max_completion_tokens: 1000 } }] },
      { id, paths: [{ path, model: { sats_pricing: canonicalPricing, context_length: 8000, max_completion_tokens: 2000 } }] },
    ] })) as unknown as typeof fetch;
    try {
      const service = createModelService({
        bootstrapProviders: async () => [baseUrl], syncReviewedProvidersFromNostr: async () => null,
        getAllCachedModels: () => cached, getBaseUrls: () => [baseUrl],
        getModelIdMappings: () => mappings, getModelPathWhitelist: () => whitelist,
      } as never, manager, { getState: () => ({
        baseUrlsList: [baseUrl], disabledProviders: [], manuallyDisabledProviders: [], manuallyEnabledProviders: [],
      }) } as never);
      const candidate = (await manager.getModelPathProviderRanking(alias))[0]!;
      expect(candidate.cost).toBeCloseTo(10.2, 6);
      expect(candidate.satsPricing).toMatchObject(canonicalPricing);
      const node = (await service.getModelPaths(alias, false, false, true))!.nodes[0]!;
      expect(node.rankedOnPin).toBe(true);
      expect(node.rankCost).toBeCloseTo(candidate.cost, 6);
      expect(node.routes).toHaveLength(1);
      expect(node.routes[0]!.pricing).toMatchObject(canonicalPricing);
      expect(node.routes[0]!.cost).toBeCloseTo(candidate.cost, 6);
      expect(node.routes[0]!.pricingSource).toBe("path");
      const displayCandidate = (await service.getModelPaths(alias, false, false, true, true))!.candidates![0]!;
      expect(displayCandidate.route.contextLength).toBe(8000);
      expect(displayCandidate.route.maxCompletionTokens).toBe(2000);
      expect(displayCandidate.route.pricing).toMatchObject(canonicalPricing);
      expect(displayCandidate.route.cost).toBeCloseTo(candidate.cost, 6);
    } finally {
      globalThis.fetch = originalFetch;
      clearModelPathsCache();
    }
  });

  it("follows live policy, aliases, cheapest eligible route, cooldowns and toggle", async () => {
    const id = "display-policy-fixture";
    const alias = "display-policy-alias";
    const a = "https://display-a.example/", b = "https://display-b.example/";
    const outside = "https://display-outside.example/", off = "https://display-off.example/";
    const selector = (endpoint: string) => new URLSearchParams({ url: "https://upstream.example/v1", "model-id": id, endpoint }).toString();
    const expensive = selector("first"), cheap = selector("second"), unlisted = selector("not-policy");
    const model = { id, name: id, sats_pricing: { prompt: 1, completion: 1 } };
    const cached = Object.fromEntries([a, b, outside, off].map(url => [url, [model]]));
    let disabled = [off];
    let whitelist = { [id]: { nodes: [b, a, off], routes: [
      { url: "https://upstream.example/v1", endpoint: "first" },
      { url: "https://upstream.example/v1", endpoint: "second" },
    ] } };
    const discovery = {
      getCachedModels: () => cached, getModelIdMappings: () => ({ [alias]: id }),
      getModelPathWhitelist: () => whitelist, getDisabledProviders: () => disabled,
      getCachedMints: () => ({}), getCachedProviderInfo: () => ({}), getBaseUrlsList: () => Object.keys(cached),
    };
    const manager = new ProviderManager(discovery as never);
    const policyRefreshes: boolean[] = [];
    const originalCooldown = manager.isOnCooldown.bind(manager);
    let coolCheap = false;
    manager.isOnCooldown = (url, modelId, path) =>
      (coolCheap && path === cheap) || originalCooldown(url, modelId, path);
    const originalFetch = globalThis.fetch;
    clearModelPathsCache();
    globalThis.fetch = (async () => Response.json({ data: [
      { path: expensive, model: { id, sats_pricing: { prompt: 0.005, completion: 0.002 } } },
      { path: cheap, model: { id, sats_pricing: { prompt: 0.0004, completion: 0.0005 } } },
      { path: unlisted, model: { id, sats_pricing: { prompt: 0.00001, completion: 0.00001 } } },
    ] })) as unknown as typeof fetch;
    try {
      const service = createModelService({
        bootstrapProviders: async () => Object.keys(cached), syncReviewedProvidersFromNostr: async () => null,
        getAllCachedModels: () => cached, getBaseUrls: () => Object.keys(cached),
        getModelIdMappings: discovery.getModelIdMappings, getModelPathWhitelist: discovery.getModelPathWhitelist,
        fetchModelPathWhitelist: async (force: boolean) => { policyRefreshes.push(force); return whitelist; },
      } as never, manager, { getState: () => ({
        baseUrlsList: Object.keys(cached), disabledProviders: disabled,
        manuallyDisabledProviders: [], manuallyEnabledProviders: [],
      }) } as never);
      const ranking = await manager.getModelPathProviderRanking(alias);
      expect(ranking[0]!.selector).toBe(cheap);
      expect(ranking[0]!.baseUrl).toBe(b); // Equal cost: policy node order beats URL order.
      const candidates = (await service.getModelPaths(alias, false, false, true, true))!;
      expect(candidates.candidateStatus).toBe("ranked");
      expect(candidates.nodes).toEqual([]);
      expect(candidates.candidates!.map(candidate => [candidate.baseUrl, candidate.route.path])).toEqual(
        ranking.map(candidate => [candidate.baseUrl, candidate.selector]));
      expect(candidates.candidates!.map(candidate => candidate.baseUrl)).toEqual([b, a, b, a]);
      expect(candidates.candidates!.every(candidate => candidate.route.path !== unlisted)).toBe(true);
      await service.getModelPaths(alias, true, false, true, true);
      expect(policyRefreshes).toEqual([true]);
      const display = (await service.getModelPaths(alias, false, true, true))!;
      expect(display.nodes).toHaveLength(4);
      expect(display.nodes.slice(0, 2).map(node => node.baseUrl)).toEqual([b, a]);
      for (const node of display.nodes) {
        expect(node.routes.filter(route => route.pinned).map(route => route.path)).toEqual(
          [a, b].includes(node.baseUrl) ? [cheap] : []);
      }
      coolCheap = true;
      const cooledCandidates = (await service.getModelPaths(alias, false, false, true, true))!;
      expect(cooledCandidates.candidates!.map(candidate => candidate.route.path)).toEqual([expensive, expensive]);
      const offCandidates = (await service.getModelPaths(alias, false, false, false, true))!;
      expect(offCandidates.candidates).toEqual([]);
      expect(offCandidates.candidateStatus).toBe("off");
      const cooled = (await service.getModelPaths(alias, false, true, true))!;
      expect(cooled.nodes[0]!.routes.find(route => route.pinned)!.path).toBe(expensive);
      const toggledOff = (await service.getModelPaths(alias, false, true, false))!;
      expect(toggledOff.nodes.every(node => node.routes.every(route => !route.pinned))).toBe(true);
      coolCheap = false;
      disabled = [a, b, off];
      const disabledCandidates = (await service.getModelPaths(alias, false, false, true, true))!;
      expect(disabledCandidates.candidates).toEqual([]);
      expect(disabledCandidates.candidateStatus).toBe("no-eligible-routes");
      expect((await service.getModelPaths(alias, false, true, true))!.nodes.every(node =>
        node.routes.every(route => !route.pinned))).toBe(true);
      disabled = [off];
      whitelist = {} as typeof whitelist;
      const noPolicy = (await service.getModelPaths(alias, false, false, true, true))!;
      expect(noPolicy.candidates).toEqual([]);
      expect(noPolicy.candidateStatus).toBe("no-policy");
      expect((await service.getModelPaths(alias, false, true, true))!.nodes.every(node =>
        node.routes.every(route => !route.pinned))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      clearModelPathsCache();
    }
  });
});

/**
 * The curated image-model recommendation list is optional metadata on a
 * catalogue read: an unreachable curation must never fail `GET /models`, and a
 * successful one is passed through unchanged (order is the ranking).
 */
describe("createModelService.getImageModelCuration", () => {
  const emptyStore = { getState: () => ({}) } as unknown as SdkStore;

  it("returns the SDK snapshot in the published order", async () => {
    const curation = {
      models: ["best-image-model", "cheaper-image-model"],
      groups: [{ name: "Best", models: ["best-image-model"] }],
    };
    const calls: boolean[] = [];
    const service = createModelService(
      {
        fetchImageModelCuration: async (forceRefresh: boolean) => {
          calls.push(forceRefresh);
          return curation;
        },
      } as never,
      {} as never,
      emptyStore,
    );

    expect(await service.getImageModelCuration()).toEqual(curation);
    expect(await service.getImageModelCuration(true)).toEqual(curation);
    expect(calls).toEqual([false, true]);
  });

  it("degrades to an empty list when the fetch throws", async () => {
    const service = createModelService(
      {
        fetchImageModelCuration: async () => {
          throw new Error("relays unreachable");
        },
      } as never,
      {} as never,
      emptyStore,
    );

    expect(await service.getImageModelCuration()).toEqual({ models: [], groups: [] });
  });

  it("keeps refreshing providers when the curation fetch throws", async () => {
    const providers = ["https://provider.example"];
    const calls: string[] = [];
    const updates: { baseUrls?: string[]; disabled?: string[] } = {};
    const store = {
      getState: () => ({
        disabledProviders: [],
        setBaseUrlsList: (urls: string[]) => { updates.baseUrls = urls; },
        setDisabledProviders: (urls: string[]) => { updates.disabled = urls; },
      }),
    } as unknown as SdkStore;
    const service = createModelService(
      {
        bootstrapProviders: async () => { calls.push("providers"); return providers; },
        fetchRoutstr21Models: async () => { calls.push("routstr21"); return []; },
        fetchImageModelCuration: async () => {
          calls.push("curation");
          throw new Error("relays unreachable");
        },
        fetchModels: async () => { calls.push("models"); return []; },
        syncReviewedProvidersFromNostr: async () => { calls.push("reviews"); return null; },
      } as never,
      {} as never,
      store,
    );

    await service.refreshProvidersAndModels();

    expect(calls).toEqual(["providers", "routstr21", "curation", "models", "reviews"]);
    expect(updates.baseUrls).toEqual(providers);
  });
});
