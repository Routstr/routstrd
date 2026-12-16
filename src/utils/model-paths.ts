/**
 * Model-path inventory: types, selector decoding, ranking, and CLI rendering,
 * shared by the daemon (`GET /models/:id/paths`) and the
 * `routstrd models -m <id> --paths` command.
 *
 * A *model path* is the opaque selector a routstr node advertises for one
 * upstream route of a model on `GET /v1/models/paths/{model}` and a client
 * pins per request with the `x-routstr-model-path` header (see the SDK's
 * `utils/modelPaths.ts`). One node advertises many routes per model — a dozen
 * to thirty for `deepseek-v4.1-flash`, one per OpenRouter subprovider plus the
 * direct upstreams — and each route prices and fails independently. The
 * inventory is therefore per node *and* per route.
 *
 * Ranking mirrors the router (the SDK's `ProviderManager`), which does not
 * compare a single token class but what one request would be *billed*:
 *
 *  - every route is priced with the SDK's `estimateCost` against
 *    `WARM_COST_BASKET` — the basket routing ranks on (100k prompt tokens at a
 *    90% cache hit, 2k completion) — so a route's cache rate carries the 90% of
 *    the prompt it mostly serves;
 *  - inside a node, routes are listed cheapest cost first;
 *  - the service marks each eligible node's best automatic candidate from the
 *    SDK policy ranking and preserves that node order ahead of other inventory;
 *  - other nodes use their cheapest advertised route for inventory sorting,
 *    not as a prediction of unpinned provider routing.
 *
 * A route on cooldown is still listed (it is advertised, just skipped for now)
 * but never decides the node's rank.
 */

import {
  estimateCost,
  hasUsableTokenRates,
  WARM_COST_BASKET,
  type ModelSatsPricing,
} from "@routstr/sdk/bun";

/** Per-route pricing as advertised on `GET /v1/models/paths` (sats per token). */
export interface ModelPathPricing {
  prompt: number;
  completion: number;
  request: number;
  max_cost: number;
  /**
   * Sats per prompt token served from the upstream cache. `0` (or absent)
   * means the node announced no cache rate, which is not "free": an unusable
   * cache rate bills at the prompt rate, so the table renders `-` rather than
   * claiming a discount the node never offered.
   */
  input_cache_read?: number;
  /** Sats per prompt token written into the upstream cache; `0` = not announced. */
  input_cache_write?: number;
}

/**
 * Where a route's effective pricing came from: the route's own metadata
 * (`path`), the node's model-level catalog entry (`model`), or nowhere
 * (`none`, route listed but unpriceable).
 */
export type ModelPathPricingSource = "path" | "model" | "none";

/** One advertised upstream route of a model on one node. */
export interface ModelPathRoute {
  /** Verbatim advertised selector — the `x-routstr-model-path` value. */
  path: string;
  /** Decoded `url` parameter: the upstream base URL. */
  upstream: string;
  /** Decoded `endpoint` parameter (OpenRouter subprovider tag), if any. */
  endpoint: string | null;
  /**
   * Decoded `model-id` parameter: the spelling this upstream expects, which a
   * pinned request must also carry in its body. Differs from the requested id
   * on routes reachable only through a variant spelling.
   */
  modelId: string | null;
  /** Effective pricing: the route's own, else the model-level one. */
  pricing: ModelPathPricing | null;
  pricingSource: ModelPathPricingSource;
  contextLength: number | null;
  maxCompletionTokens: number | null;
  /** Path-scoped cooldown: routing currently skips this route on this node. */
  onCooldown: boolean;
  /** Cheapest eligible automatic-policy candidate on this node, if enabled. */
  pinned: boolean;
  /**
   * Sats one warm request would cost on this route (the SDK's
   * `WARM_COST_BASKET`, the basket routing ranks on), or null when the route
   * publishes no price it could be billed at. Set by
   * {@link rankModelPathNodes}; absent on routes built but not yet ranked.
   */
  cost?: number | null;
}

/** One node's advertised routes for a model. */
export interface ModelPathNode {
  baseUrl: string;
  /** Advertised routes, cheapest warm-request cost first. */
  routes: ModelPathRoute[];
  /**
   * Routing currently excludes this node (a disabled provider). Only set when
   * the inventory was asked for every node (`includeDisabled` / `--all`);
   * otherwise such a node is not listed at all. The node is priced and ranked
   * like the others, and the renderer flags it.
   */
  disabled?: boolean;
  /**
   * Ranking metric: sats one warm request would cost on the route routing
   * would use first, or null when the node has no priced route off cooldown.
   */
  rankCost: number | null;
  /** True when {@link rankCost} comes from the pinned route. */
  rankedOnPin: boolean;
}

/** A node the inventory could not cover, and why. */
export interface ModelPathSkipped {
  baseUrl: string;
  reason: string;
}

/** Payload of `GET /models/:id/paths` and input of {@link formatModelPaths}. */
export interface ModelPathsOutput {
  /** The requested model id. */
  id: string;
  name?: string;
  description?: string;
  contextLength?: number;
  nodes: ModelPathNode[];
  skipped: ModelPathSkipped[];
  /** Present only for the opt-in candidate API view (the CLI default). */
  candidates?: Array<{ baseUrl: string; route: ModelPathRoute }>;
  candidateStatus?: "ranked" | "off" | "no-policy" | "no-eligible-routes";
}

/** Decoded parts of one advertised selector. */
export interface DecodedModelPathSelector {
  upstream: string;
  modelId: string;
  endpoint: string | null;
}

/** Inverse of the node's `quote_plus` encoding: `+` decodes as a space. */
function decodeFormValue(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, " "));
}

/**
 * Decode an advertised selector into its parts; null when malformed.
 *
 * Mirrors the SDK's selector parsing deliberately: `url` and `model-id` are
 * required, `endpoint` is optional, the legacy `provider-id` parameter is
 * tolerated and ignored, and the encoding is `quote_plus`. The display must
 * agree with what the SDK accepts, so the rules are duplicated rather than
 * guessed at.
 */
export function decodeModelPathSelector(
  selector: string,
): DecodedModelPathSelector | null {
  const params = new Map<string, string>();
  for (const pair of selector.split("&")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) return null;
    const key = pair.slice(0, eq);
    if (params.has(key)) return null;
    let value: string;
    try {
      value = decodeFormValue(pair.slice(eq + 1));
    } catch {
      return null; // malformed percent-encoding
    }
    if (!value.trim()) return null;
    params.set(key, value);
  }
  const upstream = params.get("url");
  const modelId = params.get("model-id");
  if (!upstream || !modelId) return null;
  return { upstream, modelId, endpoint: params.get("endpoint") ?? null };
}

/** A price that is missing or unusable sorts as "never cheapest". */
function priceOrInfinity(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : Number.POSITIVE_INFINITY;
}

/**
 * What one warm request would cost on a route, in sats — the SDK's
 * `estimateCost` against `WARM_COST_BASKET`, the same function and basket
 * `getProviderPriceRankingForModel` sorts routing on. Every price comparison
 * in routstrd goes through this, so the model list, the provider table and the
 * route inventory all rank on one key.
 *
 * Null when the route publishes rates that are not prices (NaN, ±inf,
 * negative) or no pricing at all: such a route cannot be billed, so it must
 * never win a comparison. The per-request fee is excluded from the total the
 * SDK returns, which is right — a node bills token classes, not the request.
 */
export function warmCost(
  pricing: Partial<ModelSatsPricing> | null | undefined,
): number | null {
  if (!hasUsableTokenRates(pricing)) return null;
  const total = estimateCost(pricing, WARM_COST_BASKET).total;
  return Number.isFinite(total) ? total : null;
}

/** Cost of a route, or +Infinity when it has none (sorts last). */
function costOrInfinity(route: ModelPathRoute): number {
  const { cost } = route;
  return typeof cost === "number" && Number.isFinite(cost)
    ? cost
    : Number.POSITIVE_INFINITY;
}

/**
 * Cheapest warm-request cost first, then cheap prompt, then upstream/endpoint/
 * path. The tiebreaks only order routes the basket prices identically, so they
 * never contradict the ranking; they keep the output independent of input and
 * cache order.
 */
function compareRoutes(a: ModelPathRoute, b: ModelPathRoute): number {
  return (
    costOrInfinity(a) - costOrInfinity(b) ||
    priceOrInfinity(a.pricing?.prompt) - priceOrInfinity(b.pricing?.prompt) ||
    a.upstream.localeCompare(b.upstream) ||
    (a.endpoint ?? "").localeCompare(b.endpoint ?? "") ||
    a.path.localeCompare(b.path)
  );
}

/**
 * Price and sort inventory using the warm basket. A marked automatic candidate
 * supplies its node's metric, otherwise the cheapest route does. The service
 * subsequently places automatic candidates first in SDK ranking order.
 *
 * Callers must resolve pricing (including the model-level fallback) and
 * per-route cooldowns before calling: a route on cooldown is shown but never
 * becomes the cost its node is ranked on.
 */
export function rankModelPathNodes(nodes: ModelPathNode[]): ModelPathNode[] {
  return nodes
    .map((node) => {
      const routes = node.routes
        .map((route) => ({ ...route, cost: warmCost(route.pricing) }))
        .sort(compareRoutes);
      const priced = (route: ModelPathRoute) =>
        costOrInfinity(route) !== Number.POSITIVE_INFINITY;
      const pinned = routes.find(
        (route) => route.pinned && !route.onCooldown && priced(route),
      );
      const cheapest = routes.find((route) => !route.onCooldown && priced(route));
      const ranked = pinned ?? cheapest;
      return {
        ...node,
        routes,
        rankCost: ranked ? ranked.cost ?? null : null,
        rankedOnPin: ranked !== undefined && ranked === pinned,
      };
    })
    .sort((a, b) => {
      const left = a.rankCost ?? Number.POSITIVE_INFINITY;
      const right = b.rankCost ?? Number.POSITIVE_INFINITY;
      return left - right || a.baseUrl.localeCompare(b.baseUrl);
    });
}

/** Sats per million tokens, the unit routing prices are compared in. */
function satsPerMillion(perToken: number): string {
  return (perToken * 1_000_000).toFixed(2);
}

/** `1–3`, or `1, 3` for non-contiguous candidate ranks. */
function compressRanks(ranks: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < ranks.length; ) {
    let j = i;
    while (j + 1 < ranks.length && ranks[j + 1] === ranks[j]! + 1) j++;
    parts.push(j > i ? `${ranks[i]}–${ranks[j]}` : String(ranks[i]));
    i = j + 1;
  }
  return parts.join(", ");
}

/** `openrouter.ai/api/v1 [deepseek]`, or the raw URL when unparseable. */
function upstreamLabel(route: ModelPathRoute): string {
  let label = route.upstream;
  try {
    const url = new URL(route.upstream);
    label = `${url.host}${url.pathname}`.replace(/\/+$/, "");
  } catch {
    // Keep the advertised string; it is still the route's identity.
  }
  return route.endpoint ? `${label} [${route.endpoint}]` : label;
}

interface RouteRow {
  cost: string;
  prompt: string;
  completion: string;
  cacheRead: string;
  cacheWrite: string;
  ctx: string;
  upstream: string;
  tags: string[];
}

/** A cache rate, or `-` when the node announced none (`0` means unpriced, not free). */
function cacheRate(perToken: number | undefined): string {
  return perToken ? satsPerMillion(perToken) : "-";
}

function toRow(route: ModelPathRoute, requestedId: string): RouteRow {
  const tags: string[] = [];
  if (route.pinned) tags.push("pin");
  if (route.onCooldown) tags.push("cooldown");
  if (route.pricingSource === "model") tags.push("model price");
  if (route.pricingSource === "none") tags.push("no price");
  if (route.modelId !== null && route.modelId !== requestedId) {
    tags.push(`id ${route.modelId}`);
  }
  return {
    // The sort key, in sats for one warm request: the rate columns below are
    // per million tokens, so the ordering is not readable off them alone.
    cost:
      typeof route.cost === "number" && Number.isFinite(route.cost)
        ? route.cost.toFixed(2)
        : "-",
    prompt: route.pricing ? satsPerMillion(route.pricing.prompt) : "-",
    completion: route.pricing ? satsPerMillion(route.pricing.completion) : "-",
    cacheRead: cacheRate(route.pricing?.input_cache_read),
    cacheWrite: cacheRate(route.pricing?.input_cache_write),
    ctx: route.contextLength === null ? "-" : route.contextLength.toLocaleString(),
    upstream: upstreamLabel(route),
    tags,
  };
}

/** One node block: a rank header plus its route table. */
function renderNode(node: ModelPathNode, rank: number, requestedId: string): string[] {
  const metric =
    node.rankCost === null
      ? node.routes.some((route) => route.onCooldown)
        ? "rank unavailable (no priced route off cooldown)"
        : "rank unavailable (no priced route)"
      : `rank ${node.rankCost.toFixed(2)} sats/request ${
          node.rankedOnPin ? "(pinned route)" : "(cheapest route)"
        }`;
  // A disabled node is priced and ranked like any other, so the tag is what
  // keeps its rows from reading as routes a request could take.
  const flags = node.disabled ? "  [disabled]" : "";
  const routes = node.routes.map((route) => toRow(route, requestedId));

  const width = (select: (row: RouteRow) => string, header: string) =>
    Math.max(header.length, ...routes.map((row) => select(row).length));
  const costWidth = width((row) => row.cost, "cost");
  const promptWidth = width((row) => row.prompt, "prompt");
  const completionWidth = width((row) => row.completion, "completion");
  const cacheReadWidth = width((row) => row.cacheRead, "cache read");
  const cacheWriteWidth = width((row) => row.cacheWrite, "cache write");
  const ctxWidth = width((row) => row.ctx, "ctx");
  const upstreamWidth = width((row) => row.upstream, "upstream");

  const lines = [
    `  ${String(rank).padStart(2)}. ${node.baseUrl}  ${node.routes.length} route${
      node.routes.length === 1 ? "" : "s"
    }  ${metric}${flags}`,
    "",
    `        ${"cost".padEnd(costWidth)}  ${"prompt".padEnd(promptWidth)}  ${"completion".padEnd(completionWidth)}  ${"cache read".padEnd(cacheReadWidth)}  ${"cache write".padEnd(cacheWriteWidth)}  ${"ctx".padEnd(ctxWidth)}  upstream`,
  ];
  for (const row of routes) {
    const cells = [
      row.cost.padEnd(costWidth),
      row.prompt.padEnd(promptWidth),
      row.completion.padEnd(completionWidth),
      row.cacheRead.padEnd(cacheReadWidth),
      row.cacheWrite.padEnd(cacheWriteWidth),
      row.ctx.padEnd(ctxWidth),
      row.upstream.padEnd(upstreamWidth),
    ];
    const suffix = row.tags.length > 0 ? `  [${row.tags.join(", ")}]` : "";
    lines.push(`        ${cells.join("  ").trimEnd()}${suffix}`);
  }
  return lines;
}

/** Render a `/models/:id/paths` payload for `routstrd models -m <id> --paths`. */
export function formatModelPaths(output: ModelPathsOutput): string {
  const title =
    output.name && output.name !== output.id
      ? `${output.id} (${output.name})`
      : output.id;
  if (output.candidates) {
    const lines = [`Automatic model-path candidates for ${title}`, ""];
    const empty = {
      off: "Automatic model-path selection is off; requests use plain provider-price routing without a route pin.",
      "no-policy": "No automatic policy applies to this model; requests use plain provider-price routing without a route pin.",
      "no-eligible-routes": "No eligible automatic routes; requests fall back to plain provider-price routing without a route pin.",
      ranked: "",
    };
    if (!output.candidates.length) lines.push(`  ${empty[output.candidateStatus ?? "no-eligible-routes"]}`);
    else {
      const safeText = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
      // One row per upstream route: the same route advertised by several nodes
      // collapses into a single row, with each candidate's cost and node kept
      // pairwise in candidate order. The # cell keeps the original SDK
      // candidate ranks so the collapsed table still reads in ranking order.
      const groups = new Map<string, {
        route: string;
        ranks: number[];
        costs: string[];
        nodes: string[];
      }>();
      output.candidates.forEach(({ baseUrl, route }, index) => {
        let node = "unknown node";
        try {
          const url = new URL(baseUrl);
          // Match the upstream-route style: host (+ path/port when present),
          // no scheme and no trailing slash.
          node = `${url.host}${url.pathname}`.replace(/\/+$/, "");
        } catch { /* Never print malformed URLs or embedded credentials. */ }
        const routeLabel = safeText(upstreamLabel(route));
        const nodeLabel = safeText(node);
        const cost =
          typeof route.cost === "number" && Number.isFinite(route.cost)
            ? route.cost.toFixed(2)
            : "-";
        // The model-id part keeps distinct variant spellings apart even when
        // their display labels match.
        const key = `${routeLabel}\0${route.modelId ?? ""}`;
        const existing = groups.get(key);
        if (existing) {
          existing.ranks.push(index + 1);
          existing.costs.push(cost);
          existing.nodes.push(nodeLabel);
        } else {
          groups.set(key, {
            route: routeLabel,
            ranks: [index + 1],
            costs: [cost],
            nodes: [nodeLabel],
          });
        }
      });
      const rows = [...groups.values()].map((group) => ({
        rank: compressRanks(group.ranks),
        route: group.route,
        cost: group.costs.join(" / "),
        nodes: group.nodes.join(", "),
      }));
      const rankWidth = Math.max("#".length, ...rows.map(row => row.rank.length));
      const routeWidth = Math.max("upstream route".length, ...rows.map(row => row.route.length));
      const costWidth = Math.max("cost".length, ...rows.map(row => row.cost.length));
      lines.push(`  ${"#".padStart(rankWidth)}  ${"upstream route".padEnd(routeWidth)}  ${"cost".padStart(costWidth)}  proxy nodes`);
      rows.forEach((row) => {
        lines.push(`  ${row.rank.padStart(rankWidth)}  ${row.route.padEnd(routeWidth)}  ${row.cost.padStart(costWidth)}  ${row.nodes}`);
      });
    }
    lines.push(
      "  Cost: sats per warm request (100k input, 90% cache hit; 2k output). SDK candidate order.",
      "  Repeated routes collapse into one row; # keeps the SDK candidate ranks and",
      "  the costs/nodes columns stay aligned pairwise per node. Wallet eligibility/failure",
      "  scope may skip routes; exhaustion falls back unpinned. Overrides excluded.",
      "  Use --all for full advertised inventory.",
    );
    return lines.join("\n");
  }
  const routeCount = output.nodes.reduce((sum, node) => sum + node.routes.length, 0);
  const lines: string[] = [`Model paths for ${title}`, ""];

  if (output.nodes.length === 0) {
    lines.push("  No node advertises model paths for this model.");
  } else {
    const hasPin = output.nodes.some((node) =>
      node.routes.some((route) => route.pinned),
    );
    lines.push(
      `  ${output.nodes.length} node${output.nodes.length === 1 ? "" : "s"}, ${routeCount} advertised route${
        routeCount === 1 ? "" : "s"
      }, automatic candidates first, then inventory by warm cost:`,
      "  Automatic candidate nodes follow SDK policy-ranking order. Other inventory nodes",
      "  use their cheapest advertised route; this is not an unpinned routing prediction.",
      "  Routes are cheapest cost first inside each node; unpriced routes come last.",
      "  cost = sats for the SDK's WARM_COST_BASKET (100k prompt tokens at a 90% cache hit,",
      "  2k completion) — the basket getProviderPriceRankingForModel ranks routing on. The",
      "  prompt/completion/cache columns are sats per million tokens.",
      "  A \"-\" cache cell means the node advertises no cache rate there, so those tokens",
      "  bill at the prompt rate.",
    );
    if (hasPin) {
      lines.push(
        "  [pin] marks each node's best eligible automatic-policy candidate, not a forced-provider pin.",
        "  The first candidate is the default ranking winner; wallet mint eligibility or explicit",
        "  provider/model-path overrides can change the actual request selection.",
      );
    }
    if (output.nodes.some((node) => node.disabled)) {
      lines.push(
        "  [disabled] marks a node routing currently excludes: it carries its price and",
        "  inventory position, but it is never an automatic candidate.",
      );
    }
    lines.push("");
    output.nodes.forEach((node, index) => {
      lines.push(...renderNode(node, index + 1, output.id), "");
    });
  }

  const skipped = output.skipped ?? [];
  if (skipped.length > 0) {
    lines.push("  Not shown:");
    for (const entry of skipped) {
      lines.push(`    ${entry.baseUrl}  ${entry.reason}`);
    }
  }

  // Drop the trailing blank line the node loop leaves behind.
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}
