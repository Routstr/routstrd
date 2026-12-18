import { existsSync, mkdirSync } from "fs";
import { readFile, writeFile } from "fs/promises";
import { dirname } from "path";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import type { RoutstrdConfig } from "../utils/config";
import type { IntegrationConfig, RoutstrModel } from "./registry";
import { callDaemon, getDaemonBaseUrl } from "../utils/daemon-client";

interface HermesRoutstrConfig {
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
}

const ROUTSTR_NAME_PREFIX = "Routstr (";

/** The `providers:` key Hermes' v12 migration derives from a display name
 *  (e.g. `Routstr (127.0.0.1:8008)` -> `routstr-127.0.0.1:8008`). */
function hermesProviderKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/ /g, "-")
    .replace(/[()]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** How a legacy `custom_providers:` entry is referenced from `model.provider`
 *  (e.g. `Routstr (routstr.ft.hn)` -> `custom:routstr-(routstr.ft.hn)`). */
function legacyProviderRef(name: string): string {
  return `custom:${name.toLowerCase().replace(/\s+/g, "-")}`;
}

function routstrEntryName(node: unknown): string | undefined {
  if (!isMap(node)) return undefined;
  const name = node.get("name");
  return typeof name === "string" && name.startsWith(ROUTSTR_NAME_PREFIX)
    ? name
    : undefined;
}

/** Renames legacy `custom_providers:` fields to their `providers:` equivalents.
 *  Hermes ranks `base_url` above `api` and `model` above `default_model`, so a
 *  stale legacy alias left in place would win over the values written here. */
function legacyToKeyedFields(
  legacy: Record<string, unknown>,
): Record<string, unknown> {
  const { base_url, url, model, api_mode, ...rest } = legacy;
  return {
    ...rest,
    api: base_url ?? url ?? rest.api,
    ...(model !== undefined && { default_model: model }),
    ...(api_mode !== undefined && { transport: api_mode }),
  };
}

/** Collects the owner fields of an existing Routstr entry, in either shape, so
 *  they can be folded into the single keyed entry and re-normalized. */
function keyedEntryJSON(node: unknown): Record<string, unknown> {
  if (!isMap(node)) return {};
  return legacyToKeyedFields(node.toJSON() as Record<string, unknown>);
}

export function mergeHermesConfig(
  content: string,
  routstr: HermesRoutstrConfig,
): string {
  const document = parseDocument(content || "{}", { prettyErrors: true });
  if (document.errors.length > 0) {
    throw document.errors[0];
  }

  const urlDisplay = routstr.baseUrl
    .replace(/\/v1$/, "")
    .replace(/^https?:\/\//, "");
  const providerName = `Routstr (${urlDisplay})`;
  const providerKey = hermesProviderKey(providerName);
  const provider = {
    api: routstr.baseUrl,
    name: providerName,
    api_key: routstr.apiKey,
    default_model: routstr.defaultModel,
  };

  // A `providers:`/`custom_providers:` value of the wrong shape is rejected
  // rather than overwritten: `hermes doctor` reports it as an error, and
  // replacing it would silently discard entries routstrd cannot read. An empty
  // or `null` key is not a wrong shape — it is created below.
  let providersNode = document.get("providers");
  if (providersNode != null && !isMap(providersNode)) {
    throw new Error("Hermes config `providers:` is not a mapping");
  }

  const legacyNode = document.get("custom_providers");
  if (legacyNode != null && !isSeq(legacyNode)) {
    throw new Error("Hermes config `custom_providers:` is not a list");
  }

  if (!isMap(providersNode)) {
    providersNode = document.createNode({});
    document.set("providers", providersNode);
  }

  if (content.trim() === "") {
    document.set("model", {
      default: routstr.defaultModel,
      provider: "custom",
      base_url: routstr.baseUrl,
      api_key: routstr.apiKey,
    });
  }

  // Every existing Routstr entry, in either shape, is folded into the one at
  // `providerKey`. Fields routstrd does not own (e.g. `models:`) are kept, and
  // legacy field spellings are normalized on the way in so no stale `base_url`
  // or `model` outranks the values written below.
  let carried: Record<string, unknown> = {};
  const replacedRefs = new Set<string>();

  if (isSeq(legacyNode)) {
    const kept = legacyNode.items.filter((item) => {
      const name = routstrEntryName(item);
      if (name === undefined) return true;
      carried = { ...carried, ...keyedEntryJSON(item) };
      replacedRefs.add(legacyProviderRef(name));
      return false;
    });
    if (kept.length !== legacyNode.items.length) {
      if (kept.length === 0) document.delete("custom_providers");
      else legacyNode.items = kept;
    }
  }

  if (isMap(providersNode)) {
    for (const pair of [...providersNode.items]) {
      const key = String(isScalar(pair.key) ? pair.key.value : pair.key);
      const name = routstrEntryName(pair.value);
      if (key !== providerKey && name === undefined) continue;
      carried = { ...carried, ...keyedEntryJSON(pair.value) };
      if (name !== undefined) replacedRefs.add(legacyProviderRef(name));
      replacedRefs.add(`custom:${key.toLowerCase()}`);
      // The derived key belongs to routstrd, so a non-Routstr entry parked
      // there is replaced. Hermes' own migration would have picked a suffixed
      // key instead, but a second Routstr entry is what we are removing.
      if (key !== providerKey) providersNode.delete(pair.key);
    }
  }

  const { api, name, api_key, default_model, ...preserved } = carried;
  document.setIn(["providers", providerKey], { ...provider, ...preserved });

  const providerRef = `custom:${providerKey}`;
  const currentRef = document.getIn(["model", "provider"]);
  if (
    typeof currentRef === "string" &&
    currentRef !== providerRef &&
    replacedRefs.has(currentRef.toLowerCase())
  ) {
    document.setIn(["model", "provider"], providerRef);
  }

  return document.toString();
}

export async function installHermesIntegration(
  config: RoutstrdConfig,
  apiKey: string,
  integrationConfig: IntegrationConfig,
): Promise<void> {
  const { name, configPath } = integrationConfig;

  console.log(`\nInstalling routstr configuration in ${configPath}...`);
  console.log(`Using API key for ${name}`);

  const baseUrl = getDaemonBaseUrl(config);
  const baseUrlV1 = `${baseUrl}/v1`;

  let defaultModel = "minimax-m2.7";

  try {
    const data = await callDaemon("/models");
    const models = (data.output as { models: RoutstrModel[] } | undefined)?.models || [];

    if (models.length >= 3) {
      defaultModel = models[2]!.id;
      console.log(`Using 3rd available model for new Hermes configurations: ${defaultModel}`);
    } else if (models.length > 0) {
      defaultModel = models[0]!.id;
      console.log(`Only ${models.length} models available, using ${defaultModel} for new Hermes configurations.`);
    } else {
      console.log("No models available from routstr daemon, using fallback default.");
    }
  } catch (error) {
    console.error("Failed to fetch models for Hermes integration:", error);
    console.log("Using fallback default model.");
  }

  let content = "";
  try {
    if (existsSync(configPath)) {
      content = await readFile(configPath, "utf-8");
    }
  } catch (error) {
    console.error(`Failed to read ${configPath}; leaving it unchanged:`, error);
    throw error;
  }

  let newContent: string;
  try {
    newContent = mergeHermesConfig(content, {
      baseUrl: baseUrlV1,
      apiKey,
      defaultModel,
    });
  } catch (error) {
    console.error(
      `Failed to update ${configPath}; leaving it unchanged:`,
      error,
    );
    throw error;
  }

  try {
    if (newContent === content) {
      console.log(`${configPath} already contains current routstr settings.`);
      return;
    }

    mkdirSync(dirname(configPath), { recursive: true });
    await writeFile(configPath, newContent);
    console.log(`Successfully updated ${configPath} with routstr settings.`);
  } catch (error) {
    console.error(`Failed to write to ${configPath}:`, error);
    throw error;
  }
}
