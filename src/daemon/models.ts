import {
  canonicalIdForModel,
  canonicalizeModelId,
  canonicalModelPath,
  clearModelPathsCache,
  findModelForId,
  getNodeModelPathsForModel,
  ModelManager,
  MODEL_PATH_RANKING_BUDGET_MS,
  ProviderManager,
  modelPathPolicyFor,
  parseModelPathDocument,
  type ModelPathPolicySource,
  type ModelPathWhitelist,
  type ImageModelCuration,
  type MintDiscovery,
  type Model,
  type ModelProviderPrice,
  type ModelReasoning,
  type ModelSatsPricing,
  WARM_COST_BASKET,
  type NodeModelPaths,
  type SdkStore,
} from "@routstr/sdk/bun";
import type { ExposedModel } from "./types";
import { logger } from "../utils/logger";
import {
  decodeModelPathSelector,
  rankModelPathNodes,
  type ModelPathNode,
  type ModelPathPricingSource,
  type ModelPathRoute,
  type ModelPathSkipped,
  type ModelPathsOutput,
  warmCost,
} from "../utils/model-paths";
import { longPromptRates, type ModelProviderInfo } from "../utils/model-providers";

export type { ModelProviderInfo } from "../utils/model-providers";

export type ModelWithProviders = ExposedModel & {
  providers: ModelProviderInfo[];
  /** Disabled nodes kept out of `providers`; the CLI's `--all` shows them. */
  hiddenProviders: number;
};

/**
 * A cached provider model as the catalog aggregation reads it: the metadata
 * the daemon exposes plus the fields only the provider cache carries.
 */
type PricedModel = ExposedModel & {
  sats_pricing?: ModelSatsPricing;
  reasoning?: ModelReasoning | null;
  top_provider?: { context_length?: number; max_completion_tokens?: number };
};

/**
 * How much of the metadata an integration reads a catalog entry carries, in
 * the order that costs a client the most when missing. Higher is richer.
 *
 * Two nodes serving the same model id do not always describe it equally: one
 * may publish a bare entry with no `reasoning` and a conservative context
 * window while others publish the effort allowlist and the real limits.
 * Whichever entry wins the aggregation becomes the entry every client
 * integration projects (pi's `thinkingLevelMap`, OpenCode's reasoning
 * variants, context windows), so a sparse winner silently erases capabilities
 * the model has.
 */
type MetadataRichness = {
  /** `reasoning` published (effort allowlist or map, not merely mandatory). */
  reasoning: number;
  maxCompletionTokens: number;
  contextLength: number;
};

const metadataRichness = (model: PricedModel): MetadataRichness => ({
  reasoning: model.reasoning
    ? model.reasoning.effort_map || model.reasoning.supported_efforts?.length
      ? 2
      : 1
    : 0,
  maxCompletionTokens: model.top_provider?.max_completion_tokens ?? 0,
  contextLength: model.context_length ?? 0,
});

/** Positive when `left` describes the model more completely than `right`. */
const compareRichness = (left: MetadataRichness, right: MetadataRichness): number =>
  left.reasoning - right.reasoning ||
  left.maxCompletionTokens - right.maxCompletionTokens ||
  left.contextLength - right.contextLength;

/** Per-model path lookup, injectable so tests never touch the network. */
export type NodeModelPathsFetcher = typeof getNodeModelPathsForModel;

/**
 * Sentinel for a node whose model-path lookup outlived the ranking budget.
 * The SDK bounds its own routing ranking the same way: one slow node must not
 * hold up the whole inventory. The lookup itself keeps running and fills the
 * SDK's cache for the next caller.
 */
const PATHS_BUDGET_EXCEEDED = Symbol("model-paths-budget-exceeded");

function withBudget<T>(
  work: Promise<T>,
  budgetMs: number,
): Promise<T | typeof PATHS_BUDGET_EXCEEDED> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(PATHS_BUDGET_EXCEEDED), budgetMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(PATHS_BUDGET_EXCEEDED);
      },
    );
  });
}

/**
 * Why a node that serves the model is missing from the path inventory. Kept
 * as stable strings: they are rendered verbatim by the CLI.
 */
const SKIP_ON_COOLDOWN = "on cooldown";
const SKIP_NO_PATHS = "no model paths advertised";
const SKIP_LOOKUP_TIMEOUT = "model-path lookup timed out";
const SKIP_LOOKUP_FAILED = "model-path lookup failed";

export function createModelService(
  modelManager: ModelManager,
  providerManager: ProviderManager,
  store: SdkStore,
  mintDiscovery?: MintDiscovery,
  deps: { fetchNodeModelPaths?: NodeModelPathsFetcher } = {},
) {
  const fetchNodeModelPaths =
    deps.fetchNodeModelPaths ?? getNodeModelPathsForModel;
  let providerBootstrapPromise: Promise<void> | null = null;
  let mintDiscoveryPromise: Promise<void> | null = null;
  let modelPopulationPromise: Promise<ExposedModel[]> | null = null;
  let modelPopulationStartedCold = false;

  const scheduleMintDiscovery = (providers: string[]): void => {
    if (!mintDiscovery || mintDiscoveryPromise) return;
    const discovery = mintDiscovery;
    mintDiscoveryPromise = Promise.resolve()
      .then(async () => {
        await discovery.discoverMints(providers);
        logger.log(`Discovered mints for ${providers.length} provider(s)`);
      })
      .catch((error) => logger.error("Mint discovery failed:", error))
      .finally(() => { mintDiscoveryPromise = null; });
  };

  const normalizeBaseUrl = (url: string): string =>
    url.endsWith("/") ? url : `${url}/`;

  /**
   * The most thoroughly described entry per canonical id across the cached
   * providers, cheapest among equals: built exclusively from the persisted
   * cache, because model-list reads must not wait for unavailable providers —
   * explicit and scheduled refreshes own network I/O.
   *
   * {@link compareRichness} decides first: a node that publishes reasoning or
   * a completion limit wins over one that does not, even at a higher price.
   * The catalog price is a label, not what a request is billed (routing prices
   * each attempt from its own node), so letting a cheap bare entry erase the
   * model's advertised capabilities costs every client those capabilities for
   * the sake of a price nothing routes on.
   *
   * Equal metadata falls back to the warm basket (`warmCost`), the key routing
   * ranks on, so between equally-described nodes the catalog entry is the one
   * whose node routes would pick — not the node with the lowest completion
   * rate, which a warm session never pays in full.
   *
   * One aggregation feeds both views (`getRoutstr21Models` and
   * `getAvailableModels`), so "the entry describing a model" cannot mean two
   * different things depending on which command asked.
   */
  const bestDescribedModelPerId = (): Map<string, ExposedModel & { sats_pricing?: ModelSatsPricing }> => {
    const cachedByProvider = modelManager.getAllCachedModels();
    const currentProviders = new Set(
      modelManager.getBaseUrls().map(normalizeBaseUrl),
    );
    const s = store.getState();
    const manuallyEnabled = new Set(
      (s.manuallyEnabledProviders || []).map(normalizeBaseUrl),
    );
    const disabledProviders = new Set(
      [
        ...(s.disabledProviders || []),
        ...(s.manuallyDisabledProviders || []),
      ]
        .map(normalizeBaseUrl)
        .filter((url) => !manuallyEnabled.has(url)),
    );
    const bestById = new Map<string, PricedModel>();

    for (const [baseUrl, models] of Object.entries(cachedByProvider)) {
      const normalized = normalizeBaseUrl(baseUrl);
      if (
        disabledProviders.has(normalized) ||
        (currentProviders.size > 0 && !currentProviders.has(normalized))
      ) {
        continue;
      }

      for (const model of models as PricedModel[]) {
        if (!model.sats_pricing) continue;
        // Group by canonical id so providers serving the same model under a
        // mapped variant id or alias fold into one aggregate entry.
        const canonicalId = canonicalIdForModel(model as Model);
        const existing = bestById.get(canonicalId);
        if (!existing) {
          bestById.set(canonicalId, model);
          continue;
        }
        const richness = metadataRichness(model);
        const existingRichness = metadataRichness(existing);
        const richer = compareRichness(richness, existingRichness);
        if (richer > 0) {
          bestById.set(canonicalId, model);
          continue;
        }
        if (richer < 0) continue;
        const cost = warmCost(model.sats_pricing) ?? Number.POSITIVE_INFINITY;
        const existingCost = warmCost(existing.sats_pricing) ?? Number.POSITIVE_INFINITY;
        if (cost < existingCost) {
          bestById.set(canonicalId, model);
        }
      }
    }

    return bestById;
  };

  /**
   * Cached exposure, as `getRoutstr21Models` reads it: the curated list only,
   * resolved against the aggregated provider models (never the network).
   */
  const getCachedModels = (): ExposedModel[] => [
    ...bestDescribedModelPerId().values(),
  ];

  const ensureProvidersBootstrapped = (): Promise<void> => {
    if (!providerBootstrapPromise) {
      providerBootstrapPromise = (async () => {
        const startedAt = Date.now();
        logger.log("Bootstrapping providers...");
        const providers = await modelManager.bootstrapProviders(false);
        logger.log(`Bootstrapped ${providers.length} providers`);

        // Mirror discovery into the store so `providers list` reports the same
        // set that the model manager polls and routes to. The list is
        // *replaced*, not merged: an add-only merge keeps URLs discovery no
        // longer reports (e.g. after a bootstrap regression or a provider
        // unpublishing) visible to the CLI and to per-model views while
        // routing silently ignores them.
        const {
          baseUrlsList,
          setBaseUrlsList,
          setDisabledProviders,
        } = store.getState();
        const known = new Set(baseUrlsList);
        const inSync =
          known.size === providers.length &&
          providers.every((url) => known.has(url));
        if (!inSync) {
          setBaseUrlsList(providers);
          logger.log(
            `Synced ${providers.length} discovered provider(s) into store (was ${baseUrlsList.length})`,
          );
        }

        // Mirror the review-disabled set (kind 38425) into the store. The SDK
        // applies review disables to the discovery adapter during bootstrap,
        // but `providers list` and the per-model provider views read the store,
        // so without this a fresh install reports "0 disabled" while routing
        // silently excludes the review-disabled providers.
        const reviewedDisabled = await modelManager.syncReviewedProvidersFromNostr(
          providers,
        );
        if (reviewedDisabled !== null) {
          setDisabledProviders(reviewedDisabled);
        }

        logger.log(
          `Provider bootstrap complete in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`,
        );

        // Populate the mint cache for every enabled provider. The SDK refuses
        // to spend a mint a provider does not advertise, so without this the
        // routing layer spends the wallet's largest mint and gets rejected
        // (finding #4). MintDiscovery owns its own 21-minute TTL, so repeated
        // calls within that window are cache hits and never refetch.
        scheduleMintDiscovery(providers);
      })().catch((error) => {
        providerBootstrapPromise = null;
        logger.error("Provider bootstrap failed:", error);
        throw error;
      });
    }
    return providerBootstrapPromise;
  };

  const exposeModels = (
    routstr21ModelIds: string[],
    discoveredModels: ExposedModel[],
  ): ExposedModel[] => {
    // Resolve each routstr21 id against the aggregated provider models. The
    // aggregation folds providers' mapped variant ids/aliases into one entry
    // per canonical id, but the surviving entry is the provider's raw model,
    // whose `.id` may be the variant (e.g. z-ai-glm-5-3-flash) — while still
    // carrying the full metadata (context_length, architecture, reasoning).
    // A plain id map would miss and degrade the entry to a bare stub, so
    // resolve through the SDK's model mappings (exact native id wins, same as
    // getModelProviders) and always expose the requested canonical id.
    return [...new Set(routstr21ModelIds)].map((modelId) => {
      const model = findModelForId(discoveredModels as Model[], modelId);
      return model
        ? { ...model, id: modelId }
        : { id: modelId, name: modelId };
    });
  };

  const getRoutstr21Models = async (
    forceRefresh = false,
    refreshExpired = false,
  ): Promise<ExposedModel[]> => {
    // Incremental SDK writes are not a complete warm cache. A pass which
    // started genuinely cold must finish before any reader exposes its models.
    if (modelPopulationPromise && modelPopulationStartedCold) {
      return modelPopulationPromise;
    }
    const cachedModels = getCachedModels();
    // Regular warm reads stay independent of forced/startup refreshes. Startup
    // opts into SDK TTL checks without forcing every cached provider to refetch.
    if (!forceRefresh && !refreshExpired && cachedModels.length > 0) {
      return exposeModels(
        await modelManager.fetchRoutstr21Models(false),
        cachedModels,
      );
    }

    // Cold readers and startup/explicit refreshes share one population pass.
    // A force request joins an existing pass rather than launching another.
    if (!modelPopulationPromise) {
      modelPopulationStartedCold = cachedModels.length === 0;
      modelPopulationPromise = (async () => {
        const startedAt = Date.now();
        // Bootstrap establishes mappings and review policy before aggregation.
        // Its curated-list prefetch also avoids a duplicate cold relay query.
        await ensureProvidersBootstrapped();
        const ids = await modelManager.fetchRoutstr21Models(forceRefresh);
        // The SDK populates the cache, but its return value ranks by
        // completion price rather than the warm cost used by both catalogs.
        await modelManager.fetchModels(
          modelManager.getBaseUrls(),
          forceRefresh,
        );
        logger.debug(
          `Model population complete in ${((Date.now() - startedAt) / 1000).toFixed(1)}s.`,
        );
        return exposeModels(ids, getCachedModels());
      })().finally(() => {
        modelPopulationPromise = null;
        modelPopulationStartedCold = false;
      });
    }
    return modelPopulationPromise;
  };

  /**
   * Every model the enabled providers currently serve, not just the curated
   * routstr21 list (`routstrd models --all`).
   *
   * Same aggregation as the curated view — the cheapest cached entry per
   * canonical id — so both commands describe a model with the same metadata
   * and spell its id the same way. Rows are exposed under the canonical id
   * for the same reason `exposeModels` does it: clients request canonical ids
   * and the SDK canonicalizes mapped variants on the way in, so a variant
   * spelling here would be a second name for the same row.
   *
   * A cold cache or an explicit refresh reuses the population pass
   * `getRoutstr21Models` runs (bootstrap + provider fetch) instead of adding a
   * second network pass: that pass fills exactly the cache this view reads.
   * Warm reads stay cache-only, like every other model-list read.
   *
   * Sorted by id. The curated list has a published order worth keeping, but a
   * catalog aggregated out of every provider's catalog does not: without a
   * sort, rows would be numbered in whatever order the provider cache
   * happens to be iterated, so the same node set could list differently after
   * a restart. Models without pricing are absent, exactly as in the curated
   * view: a request cannot be billed for them.
   */
  const getAvailableModels = async (
    forceRefresh = false,
    refreshExpired = false,
  ): Promise<ExposedModel[]> => {
    let bestById = bestDescribedModelPerId();
    // A cold pass can publish some provider results before it finishes.
    if (
      modelPopulationStartedCold || forceRefresh || refreshExpired || bestById.size === 0
    ) {
      await getRoutstr21Models(forceRefresh, refreshExpired);
      bestById = bestDescribedModelPerId();
    }
    return [...bestById]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([canonicalId, model]) => ({ ...model, id: canonicalId }));
  };

  /**
   * The curated image-model recommendation list (kind 38423,
   * `d = routstr-image-models`): recommended image-model ids, best first, and
   * the groups that label them.
   *
   * The list ranks the image catalogue for clients (`routstrd image --list`
   * and its default pick) and never restricts it: every image model an enabled
   * provider serves stays requestable. Like the other model-list reads this is
   * cache-only — the scheduled `refreshNostrEvents()` pass owns relay I/O and
   * the SDK persists the accepted snapshot. A curation failure is not a
   * catalogue failure, so an unreachable list degrades to empty and the
   * caller falls back to price ordering.
   */
  const getImageModelCuration = async (
    forceRefresh = false,
  ): Promise<ImageModelCuration> => {
    try {
      return await modelManager.fetchImageModelCuration(forceRefresh);
    } catch (error) {
      logger.debug("Image model curation unavailable:", error);
      return { models: [], groups: [] };
    }
  };

  /**
   * The nodes serving one model, cheapest warm request first.
   *
   * Disabled nodes are hidden unless `includeDisabled` (the CLI's `--all`)
   * asks for them: routing excludes them, so their price is not one a request
   * can get. The SDK ranking is still computed with `includeDisabled: true`,
   * because the disabled flag, the count of hidden nodes, and the model
   * metadata all come from entries a filtered ranking would not contain.
   */
  const getModelProviders = async (
    modelId: string,
    includeDisabled = false,
  ): Promise<ModelWithProviders | null> => {
    await ensureProvidersBootstrapped();

    const s = store.getState();
    const manuallyEnabled = new Set<string>(
      (s.manuallyEnabledProviders || []).map(normalizeBaseUrl),
    );
    const disabledSet = new Set<string>(
      [
        ...(s.disabledProviders || []),
        ...(s.manuallyDisabledProviders || []),
      ].filter((url) => !manuallyEnabled.has(normalizeBaseUrl(url))),
    );

    // Use the SDK ranking so the display order matches real routing, with the
    // same basket routing prices (`WARM_COST_BASKET` in the SDK's
    // resolveRequestContext); the SDK's default basket is the cold
    // prompt+completion sum, which ranks differently once cache rates differ
    // between nodes. includeDisabled keeps disabled providers in the ranking
    // so they can be counted (and shown on request); whether they reach the
    // table is decided below.
    const ranking: ModelProviderPrice[] =
      providerManager.getProviderPriceRankingForModel(modelId, {
        includeDisabled: true,
        basket: WARM_COST_BASKET,
      });

    const ranked: ModelProviderInfo[] = ranking.map((entry) => ({
      baseUrl: entry.baseUrl,
      disabled: disabledSet.has(entry.baseUrl),
      pricing: {
        // Per-token rates: the SDK resolved them from the sats_pricing the
        // node publishes, including the prompt-rate fallback it applies to a
        // cache rate that was not announced. Reading them off the entry (not
        // off a per-million field, which no longer exists) is what keeps this
        // mapping from silently rendering NaN.
        prompt: entry.rates.prompt,
        completion: entry.rates.completion,
        request: entry.rates.request,
        max_cost: entry.model.sats_pricing?.max_cost ?? 0,
        // The cache rates carry the SDK's provenance: a rate it filled in
        // from the prompt rate is not a price the node offered, and callers
        // must not present it as one.
        cache: {
          read: entry.rates.cacheRead,
          write: entry.rates.cacheWrite,
          readAdvertised: entry.rates.cacheReadSource === "advertised",
          writeAdvertised: entry.rates.cacheWriteSource === "advertised",
        },
        longPrompts: longPromptRates(entry.model),
      },
    }));

    // Nothing serves the model at all: that is the only case that is really
    // "not found". A ranking holding nothing but disabled nodes resolves to a
    // model with an empty provider list, so the CLI can say the model exists
    // but only disabled nodes serve it.
    if (ranked.length === 0) {
      return null;
    }

    const hiddenProviders = includeDisabled
      ? 0
      : ranked.filter((provider) => provider.disabled).length;
    const providers = includeDisabled
      ? ranked
      : ranked.filter((provider) => !provider.disabled);

    // Get model metadata. Prefer a provider that serves the requested
    // canonical id natively (nicest name/description); fall back to the
    // cheapest provider matched through the SDK's model mappings, since it
    // may only know the model under a mapped variant id or alias. Metadata
    // resolves off the full ranking: a model served only by disabled nodes
    // must still describe itself.
    const cheapest = ranked[0]!;
    const allModels = modelManager.getAllCachedModels();
    let modelInfo: Model | undefined;
    for (const p of ranked) {
      const exact = (allModels[p.baseUrl] as Model[] | undefined)?.find(
        (m) => m.id === modelId,
      );
      if (exact) {
        modelInfo = exact;
        break;
      }
    }
    if (!modelInfo) {
      const firstProvider = allModels[cheapest.baseUrl];
      modelInfo = firstProvider
        ? findModelForId(firstProvider as Model[], modelId)
        : undefined;
    }

    if (!modelInfo) {
      return null;
    }

    return {
      id: modelId,
      name: modelInfo.name,
      description: modelInfo.description,
      context_length: modelInfo.context_length,
      providers,
      hiddenProviders,
    };
  };

  /**
   * One node's advertised model paths for a model, decoded and priced.
   *
   * Routes are gathered across every spelling the node files the model under
   * (the fetcher probes the canonical id, its mapping variants, and the
   * node's own id/alias_ids), then deduplicated by the selector's canonical
   * identity — two selectors naming the same upstream route must not be
   * listed twice, while a route with a different upstream model-id spelling
   * stays distinct, because pinning it also changes the request body.
   *
   * Pricing is the route's own `sats_pricing`; a node that advertises no
   * per-route metadata falls back to its model-level catalog price, which is
   * what the inventory prices such a node on too. Pins are applied separately
   * from the SDK's live policy ranking, never inferred from inventory order.
   */
  const buildModelPathRoutes = (
    baseUrl: string,
    nodePaths: NodeModelPaths,
    model: Model,
    requestedId: string,
  ): ModelPathRoute[] => {
    type StagedRoute = ModelPathRoute & { identity: string };

    const byIdentity = new Map<string, StagedRoute>();
    const modelPricing = model.sats_pricing;
    for (const entry of nodePaths.data) {
      for (const { path, model: pathMeta } of entry.paths) {
        if (!path) continue;
        const identity = canonicalModelPath(path) ?? path;
        if (byIdentity.has(identity)) continue;
        const decoded = decodeModelPathSelector(path);
        const pathPricing = pathMeta?.sats_pricing ?? null;
        const pricing = pathPricing ?? modelPricing ?? null;
        const pricingSource: ModelPathPricingSource = pathPricing
          ? "path"
          : modelPricing
            ? "model"
            : "none";
        byIdentity.set(identity, {
          identity,
          path,
          upstream: decoded?.upstream ?? path,
          endpoint: decoded?.endpoint ?? null,
          modelId: decoded?.modelId ?? null,
          pricing: pricing
            ? {
                prompt: pricing.prompt ?? 0,
                completion: pricing.completion ?? 0,
                request: pricing.request ?? 0,
                max_cost: pricing.max_cost ?? 0,
                // Cache rates as advertised per route: 0 when the node
                // announces none, which the table renders as "-" (such
                // tokens bill at the prompt rate, they are not free).
                input_cache_read: pricing.input_cache_read ?? 0,
                input_cache_write: pricing.input_cache_write ?? 0,
              }
            : null,
          pricingSource,
          contextLength:
            pathMeta?.context_length ?? model.context_length ?? null,
          maxCompletionTokens: pathMeta?.max_completion_tokens ?? null,
          onCooldown: providerManager.isOnCooldown(
            baseUrl,
            requestedId,
            identity,
          ),
          pinned: false,
        });
      }
    }

    return [...byIdentity.values()].map(({ identity: _identity, ...route }) => route);
  };

  /**
   * The advertised model-path inventory of one model, across every enabled
   * node that serves it.
   *
   * Automatic candidates come first in SDK policy-ranking order. All other
   * advertised inventory is retained, sorted by cheapest warm cost; those rows
   * are not a claim about unpinned provider routing or forced-provider pins.
   *
   * Nodes on model/provider cooldown, nodes that advertise no paths for the
   * model (an older node without the model-paths endpoint, or one filing the
   * model elsewhere), and lookups that fail or outlive the SDK's ranking
   * budget are reported in `skipped` instead of being silently dropped.
   * Returns null only when no node serves the model at all.
   *
   * Disabled nodes are skipped before any I/O unless `includeDisabled` (the
   * CLI's `--all`) asks for them: routing excludes them, so probing them
   * would spend a request on data no request would use. When included they
   * carry `disabled: true` so the renderer can flag them, and they are
   * ranked and priced like every other node — the same inventory, one flag.
   *
   * `refresh` drops the SDK's cached model-path payloads first, so
   * `models -m <id> --paths --refresh` shows live data; routing refetches on
   * its next request as a result.
   */
  const getModelPaths = async (
    modelId: string,
    refresh = false,
    includeDisabled = false,
    autoModelPath = false,
    candidatesOnly = false,
  ): Promise<ModelPathsOutput | null> => {
    await ensureProvidersBootstrapped();
    if (refresh) {
      clearModelPathsCache();
      if (candidatesOnly) await modelManager.fetchModelPathWhitelist(true);
    }

    const s = store.getState();
    const manuallyEnabled = new Set<string>(
      (s.manuallyEnabledProviders || []).map(normalizeBaseUrl),
    );
    const disabledSet = new Set<string>(
      [
        ...(s.disabledProviders || []),
        ...(s.manuallyDisabledProviders || []),
      ]
        .map(normalizeBaseUrl)
        .filter((url) => !manuallyEnabled.has(url)),
    );

    const mappings = modelManager.getModelIdMappings();
    const allModels = modelManager.getAllCachedModels();
    const policy = autoModelPath
      ? modelPathPolicyFor(modelId, modelManager.getModelPathWhitelist(), mappings)
      : undefined;
    // Use the installed router's ranking, including policy node eligibility,
    // route pricing, cooldowns and tie breaks. Inventory remains independent so
    // --all and non-policy rows do not disappear from the display.
    const ranking = policy
      ? await providerManager.getModelPathProviderRanking(modelId)
      : [];
    if (candidatesOnly) {
      const modelInfo = Object.values(allModels).flatMap(models => models as Model[])
        .map(model => findModelForId([model], modelId, mappings)).find(Boolean);
      if (!modelInfo) return null;
      // Preserve every SDK-ranked (node, selector) alternative globally. Node
      // grouping would reorder interleaved route-scoped failover candidates.
      const pathLookups = new Map<string, Promise<NodeModelPaths | null>>();
      const canonicalId = canonicalizeModelId(modelId, mappings).toLowerCase();
      const candidates = await Promise.all(ranking.filter(candidate => !disabledSet.has(normalizeBaseUrl(candidate.baseUrl)))
        .map(async candidate => {
          let lookup = pathLookups.get(candidate.baseUrl);
          if (!lookup) {
            lookup = withBudget(fetchNodeModelPaths(candidate.baseUrl, modelId, {
              mappings, extraSpellings: [candidate.model.id, ...(candidate.model.alias_ids ?? [])],
            }), MODEL_PATH_RANKING_BUDGET_MS).then(value => value === PATHS_BUDGET_EXCEEDED ? null : value);
            pathLookups.set(candidate.baseUrl, lookup);
          }
          const nodePaths = await lookup;
          // Match the SDK resolver: canonical requested spelling wins a
          // contested selector, then payload order. Keep its route limits but
          // always use the SDK candidate's selected pricing, never alias price.
          const entries = (nodePaths?.data ?? []).filter(entry =>
            [entry.id, ...(entry.alias_ids ?? [])].some(spelling =>
              canonicalizeModelId(spelling, mappings).toLowerCase() === canonicalId));
          const ordered = [
            ...entries.filter(entry => entry.id.toLowerCase() === canonicalId),
            ...entries.filter(entry => entry.id.toLowerCase() !== canonicalId),
          ];
          const identity = canonicalModelPath(candidate.selector) ?? candidate.selector;
          const metadata = ordered.flatMap(entry => entry.paths).find(entry =>
            (canonicalModelPath(entry.path) ?? entry.path) === identity)?.model;
          const routes = buildModelPathRoutes(candidate.baseUrl, { data: [{
            id: candidate.model.id, alias_ids: [], paths: [{ path: candidate.selector,
              model: { ...metadata, sats_pricing: candidate.satsPricing ?? undefined } }],
          }], updatedAt: null }, candidate.model, modelId);
          const route = routes[0]!;
          return { baseUrl: candidate.baseUrl, route: { ...route, cost: candidate.cost } };
        }));
      return {
        id: modelId, name: modelInfo.name, description: modelInfo.description,
        contextLength: modelInfo.context_length, nodes: [], skipped: [], candidates,
        candidateStatus: !autoModelPath ? "off" : !policy ? "no-policy" :
          candidates.length ? "ranked" : "no-eligible-routes",
      };
    }
    const nodes: ModelPathNode[] = [];
    const skipped: ModelPathSkipped[] = [];

    // Deterministic input order: the inventory must not depend on the cached
    // model map's insertion order (nor may the model metadata it reports).
    const baseUrls = Object.keys(allModels).sort();
    const providersInOrder = baseUrls.map(
      (baseUrl) => (allModels[baseUrl] ?? []) as Model[],
    );

    await Promise.all(
      baseUrls.map(async (baseUrl) => {
        const disabled = disabledSet.has(normalizeBaseUrl(baseUrl));
        if (disabled && !includeDisabled) return;
        const models = (allModels[baseUrl] ?? []) as Model[];
        const model = findModelForId(models, modelId, mappings);
        if (!model) return;

        if (providerManager.isOnCooldown(baseUrl, modelId)) {
          skipped.push({ baseUrl, reason: SKIP_ON_COOLDOWN });
          return;
        }

        const nodePaths = await withBudget(
          fetchNodeModelPaths(baseUrl, modelId, {
            mappings,
            extraSpellings: [model.id, ...(model.alias_ids ?? [])],
          }),
          MODEL_PATH_RANKING_BUDGET_MS,
        );
        if (nodePaths === PATHS_BUDGET_EXCEEDED) {
          skipped.push({ baseUrl, reason: SKIP_LOOKUP_TIMEOUT });
          return;
        }
        if (!nodePaths) {
          skipped.push({ baseUrl, reason: SKIP_LOOKUP_FAILED });
          return;
        }

        const routes = buildModelPathRoutes(
          baseUrl,
          nodePaths,
          model,
          modelId,
        );
        if (routes.length === 0) {
          skipped.push({ baseUrl, reason: SKIP_NO_PATHS });
          return;
        }

        nodes.push({
          baseUrl,
          routes,
          rankCost: null,
          rankedOnPin: false,
          // Only set when the node is here because of `includeDisabled`;
          // an enabled node's payload stays as it was.
          ...(disabled ? { disabled: true } : {}),
        });
      }),
    );

    // Model metadata: prefer a node that serves the requested id natively
    // (nicest name/description), then any node matched through the SDK's
    // mappings, which may only know a variant spelling.
    let modelInfo: Model | undefined;
    for (const models of providersInOrder) {
      const exact = models.find((m) => m.id === modelId);
      if (exact) {
        modelInfo = exact;
        break;
      }
    }
    if (!modelInfo) {
      for (const models of providersInOrder) {
        modelInfo = findModelForId(models, modelId, mappings);
        if (modelInfo) break;
      }
    }
    if (!modelInfo) return null;

    const nodeOrder = new Map<string, number>();
    for (const candidate of ranking) {
      const baseUrl = normalizeBaseUrl(candidate.baseUrl);
      if (nodeOrder.has(baseUrl) || disabledSet.has(baseUrl)) continue;
      const node = nodes.find((entry) => normalizeBaseUrl(entry.baseUrl) === baseUrl);
      const identity = canonicalModelPath(candidate.selector) ?? candidate.selector;
      const route = node?.routes.find((entry) =>
        (canonicalModelPath(entry.path) ?? entry.path) === identity && !entry.onCooldown);
      if (!route) continue;
      // The same selector can appear under alias and canonical entries with
      // conflicting metadata. The SDK's selected entry, not inventory payload
      // order, owns the price used for both this pin and its displayed cost.
      if (candidate.satsPricing) {
        route.pricing = {
          prompt: candidate.satsPricing.prompt ?? 0,
          completion: candidate.satsPricing.completion ?? 0,
          request: candidate.satsPricing.request ?? 0,
          max_cost: candidate.satsPricing.max_cost ?? 0,
          input_cache_read: candidate.satsPricing.input_cache_read ?? 0,
          input_cache_write: candidate.satsPricing.input_cache_write ?? 0,
        };
        route.pricingSource = "path";
      }
      route.pinned = true;
      nodeOrder.set(baseUrl, nodeOrder.size);
    }
    const rankedNodes = rankModelPathNodes(nodes).sort((a, b) => {
      const left = nodeOrder.get(normalizeBaseUrl(a.baseUrl));
      const right = nodeOrder.get(normalizeBaseUrl(b.baseUrl));
      // Stable sort preserves warm-cost inventory order outside the ranking.
      if (left === undefined) return right === undefined ? 0 : 1;
      return right === undefined ? -1 : left - right;
    });

    return {
      id: modelId,
      name: modelInfo.name,
      description: modelInfo.description,
      contextLength: modelInfo.context_length,
      nodes: rankedNodes,
      skipped: skipped.sort((a, b) => a.baseUrl.localeCompare(b.baseUrl)),
    };
  };

  /**
   * Force-refresh everything: re-fetch Nostr provider discovery events,
   * routstr21 model list, Nostr review events, and models from all enabled
   * providers. Syncs the discovered provider list into the store.
   */
  const refreshProvidersAndModels = async (): Promise<void> => {
    // Reset the bootstrap promise so we don't reuse cached results
    providerBootstrapPromise = null;

    console.log("Force-refreshing providers from Nostr...");

    // Force-refresh provider discovery from Nostr (kind 38421)
    const providers = await modelManager.bootstrapProviders(false, true);
    console.log(`Discovered ${providers.length} providers from Nostr`);

    // Force-refresh routstr21 models from Nostr (kind 38423)
    const routstr21ModelIds = await modelManager.fetchRoutstr21Models(true);
    console.log(`Fetched ${routstr21ModelIds.length} routstr21 model IDs from Nostr`);

    // Force-refresh curated image-model recommendations from Nostr (kind 38423,
    // `d = routstr-image-models`). A separate address from the chat catalogue.
    // Read through the degrading wrapper: curation is optional metadata, so a
    // failure must not abort the rest of the refresh.
    const imageCuration = await getImageModelCuration(true);
    console.log(
      `Fetched ${imageCuration.models.length} recommended image model(s) from Nostr`,
    );

    // Force-refresh models from all providers
    const models = await modelManager.fetchModels(providers, true);
    console.log(`Fetched ${models.length} models from ${providers.length} providers`);

    // Refresh each provider's advertised mint list alongside its models so
    // routing always has current mint data (TTL-gated by MintDiscovery).
    scheduleMintDiscovery(providers);

    // Sync review events from Nostr (kind 38425) and apply disabled status
    const reviewedDisabled = await modelManager.syncReviewedProvidersFromNostr(
      providers,
      undefined,
      true,
    );
    if (reviewedDisabled && reviewedDisabled.length > 0) {
      console.log(
        `Review sync disabled ${reviewedDisabled.length} provider(s): ${reviewedDisabled.join(", ")}`,
      );
    }

    // Sync discovered providers into the store
    const { setBaseUrlsList, setDisabledProviders } = store.getState() as any;

    // Replace baseUrlsList with the fresh provider list
    setBaseUrlsList(providers);

    // Mirror the review-disabled set into the store's auto-disabled list.
    // `null` means the review sync left the adapter unchanged (e.g. no lgtm
    // reviews found), so we must not clobber the store list with an empty array.
    if (reviewedDisabled !== null) {
      setDisabledProviders(reviewedDisabled);
    }

    console.log(
      `Provider refresh complete: ${providers.length} total, ${reviewedDisabled?.length ?? store.getState().disabledProviders?.length ?? 0} review-disabled`,
    );
  };

  /**
   * The policy actually in force for one model, plus which tier supplied it.
   *
   * `local` means the node's own identity authored it (identity precedence),
   * `nostr` means it came from the configured advertiser, `none` means there is
   * no policy at all and requests route on plain provider-price order with no
   * route pin. That distinction is the difference between "my list did nothing"
   * and "there is no list yet".
   */
  const getModelPathPolicySource = (
    modelId: string,
  ): {
    source: ModelPathPolicySource;
    policy: ReturnType<typeof modelPathPolicyFor> | undefined;
  } => ({
    // The SDK owns tier attribution: the local document, not the effective
    // policy, is what distinguishes "the advertiser does not curate this model"
    // from "I turned its curation off".
    source: modelManager.getModelPathPolicySource(modelId),
    policy: modelPathPolicyFor(
      modelId,
      modelManager.getModelPathWhitelist(),
      modelManager.getModelIdMappings(),
    ),
  });

  // Serialize edits and clears: two overlapping CLI writes must not both read
  // the same local document and discard each other's changes. The SDK merges
  // per model, but it does not serialize concurrent callers.
  let policyWrites = Promise.resolve();
  const setLocalModelPaths = (
    models: Record<string, unknown>,
    options: { merge?: boolean; remove?: readonly string[] } = {},
  ): Promise<ModelPathWhitelist> => {
    const write = policyWrites.then(async () => {
      // Validate before signing: the parser is what rejects a document the
      // reader would refuse, and the SDK stores the normalized one.
      const document = parseModelPathDocument(
        JSON.stringify({ version: 1, models }),
        modelManager.getModelIdMappings(),
      );
      return modelManager.setModelPathWhitelistFromIdentity(document, options);
    });
    policyWrites = write.then(() => {}, () => {});
    return write;
  };

  return {
    ensureProvidersBootstrapped,
    getRoutstr21Models,
    getAvailableModels,
    getImageModelCuration,
    getModelProviders,
    getModelPaths,
    getModelPathPolicySource,
    setLocalModelPaths,
    refreshProvidersAndModels,
  };
}
