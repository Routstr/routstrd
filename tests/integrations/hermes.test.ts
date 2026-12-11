import { describe, expect, it } from "bun:test";
import { parse } from "yaml";
import { mergeHermesConfig } from "../../src/integrations/hermes";

const ROUTSTR = {
  baseUrl: "http://localhost:8008/v1",
  apiKey: "routstr-key",
  defaultModel: "deepseek-v4-flash",
};

const ROUTSTR_KEY = "routstr-localhost:8008";

const ROUTSTR_ENTRY = {
  api: ROUTSTR.baseUrl,
  name: "Routstr (localhost:8008)",
  api_key: ROUTSTR.apiKey,
  default_model: ROUTSTR.defaultModel,
};

describe("mergeHermesConfig", () => {
  it("writes the Routstr provider as a keyed providers: entry", () => {
    const merged = parse(mergeHermesConfig("other_setting: true\n", ROUTSTR));

    expect(merged.providers).toEqual({ [ROUTSTR_KEY]: ROUTSTR_ENTRY });
    expect(merged.custom_providers).toBeUndefined();
  });

  it("creates the providers: mapping when the key is present but empty", () => {
    for (const existing of ["providers:\n", "providers: null\n", "providers: {}\n"]) {
      const merged = parse(mergeHermesConfig(existing, ROUTSTR));
      expect(merged.providers).toEqual({ [ROUTSTR_KEY]: ROUTSTR_ENTRY });
    }
  });

  it("derives the provider key the way Hermes' v12 migration does", () => {
    const merged = parse(
      mergeHermesConfig("other_setting: true\n", {
        ...ROUTSTR,
        baseUrl: "http://127.0.0.1:8008/v1",
      }),
    );

    expect(Object.keys(merged.providers)).toEqual(["routstr-127.0.0.1:8008"]);
    expect(merged.providers["routstr-127.0.0.1:8008"].name).toBe(
      "Routstr (127.0.0.1:8008)",
    );
  });

  it("preserves the user's model and unrelated providers in both shapes", () => {
    const existing = `model:
  default: user-model
  provider: custom
  base_url: https://user.example/v1
  api_key: user-key

custom_providers:
  - name: User Provider
    base_url: https://user.example/v1
    api_key: user-key
    model: user-model

providers:
  user-keyed:
    api: https://keyed.example/v1
    name: User Keyed
    default_model: keyed-model

other_setting: true
`;

    const merged = parse(mergeHermesConfig(existing, ROUTSTR));

    expect(merged.model).toEqual({
      default: "user-model",
      provider: "custom",
      base_url: "https://user.example/v1",
      api_key: "user-key",
    });
    expect(merged.other_setting).toBe(true);
    expect(merged.custom_providers).toEqual([
      {
        name: "User Provider",
        base_url: "https://user.example/v1",
        api_key: "user-key",
        model: "user-model",
      },
    ]);
    expect(merged.providers).toEqual({
      "user-keyed": {
        api: "https://keyed.example/v1",
        name: "User Keyed",
        default_model: "keyed-model",
      },
      [ROUTSTR_KEY]: ROUTSTR_ENTRY,
    });
  });

  it("does not add a model configuration to an existing Hermes file", () => {
    const merged = parse(mergeHermesConfig("other_setting: true\n", ROUTSTR));

    expect(merged.model).toBeUndefined();
    expect(merged.other_setting).toBe(true);
  });

  it("creates a Routstr default when creating a new Hermes file", () => {
    const merged = parse(mergeHermesConfig("", ROUTSTR));

    expect(merged.model).toEqual({
      default: ROUTSTR.defaultModel,
      provider: "custom",
      base_url: ROUTSTR.baseUrl,
      api_key: ROUTSTR.apiKey,
    });
    expect(merged.providers).toEqual({ [ROUTSTR_KEY]: ROUTSTR_ENTRY });
  });

  it("migrates a legacy custom_providers entry into providers: without duplicating it", () => {
    const existing = `model:
  default: deepseek-v4.1-flash-1017
  provider: custom:routstr-(127.0.0.1:8008)

custom_providers:
  - name: Routstr (127.0.0.1:8008)
    base_url: http://127.0.0.1:8008/v1
    api_key: sk-existing
    model: deepseek-v4.1-flash-1017
    models:
      glm-5.3: {}
      deepseek-v4.1-flash: {}
`;

    const merged = parse(
      mergeHermesConfig(existing, {
        baseUrl: "http://127.0.0.1:8008/v1",
        apiKey: "sk-existing",
        defaultModel: "deepseek-v4.1-flash-1017",
      }),
    );

    expect(merged.custom_providers).toBeUndefined();
    expect(merged.providers).toEqual({
      "routstr-127.0.0.1:8008": {
        api: "http://127.0.0.1:8008/v1",
        name: "Routstr (127.0.0.1:8008)",
        api_key: "sk-existing",
        default_model: "deepseek-v4.1-flash-1017",
        models: { "glm-5.3": {}, "deepseek-v4.1-flash": {} },
      },
    });
    expect(merged.model.provider).toBe("custom:routstr-127.0.0.1:8008");
  });

  it("keeps unrelated legacy entries when migrating the Routstr one", () => {
    const existing = `custom_providers:
  - name: User Provider
    base_url: https://user.example/v1
  - name: Routstr (localhost:8008)
    base_url: http://localhost:8008/v1
    api_key: routstr-key
    model: deepseek-v4-flash
`;

    const merged = parse(mergeHermesConfig(existing, ROUTSTR));

    expect(merged.custom_providers).toEqual([
      { name: "User Provider", base_url: "https://user.example/v1" },
    ]);
    expect(merged.providers).toEqual({ [ROUTSTR_KEY]: ROUTSTR_ENTRY });
  });

  it("converges on one keyed entry when both shapes already hold a Routstr provider", () => {
    const existing = `custom_providers:
  - name: Routstr (localhost:8008)
    base_url: http://localhost:8008/v1
    api_key: routstr-key
    model: deepseek-v4-flash

providers:
  routstr-localhost:8008:
    api: http://localhost:8008/v1
    name: Routstr (localhost:8008)
    api_key: routstr-key
    default_model: deepseek-v4-flash
`;

    const merged = parse(mergeHermesConfig(existing, ROUTSTR));

    expect(merged.custom_providers).toBeUndefined();
    expect(merged.providers).toEqual({ [ROUTSTR_KEY]: ROUTSTR_ENTRY });
  });

  it("is idempotent over its own output", () => {
    const existing = `custom_providers:
  - name: Routstr (old-host:8008)
    base_url: http://old-host:8008/v1
    api_key: old-key
    model: old-model
`;

    const once = mergeHermesConfig(existing, ROUTSTR);
    const twice = mergeHermesConfig(once, ROUTSTR);

    expect(twice).toBe(once);
  });

  it("moves the keyed entry to the new key when the daemon URL changes", () => {
    const existing = `model:
  default: old-model
  provider: custom:routstr-old-host:8008

providers:
  routstr-old-host:8008:
    api: http://old-host:8008/v1
    name: Routstr (old-host:8008)
    api_key: old-key
    default_model: old-model
`;

    const merged = parse(mergeHermesConfig(existing, ROUTSTR));

    expect(merged.providers).toEqual({ [ROUTSTR_KEY]: ROUTSTR_ENTRY });
    expect(merged.model).toEqual({
      default: "old-model",
      provider: `custom:${ROUTSTR_KEY}`,
    });
  });

  it("repoints a legacy model.provider reference when migrating a renamed provider", () => {
    const existing = `model:
  default: old-model
  provider: custom:routstr-(old-host:8008)

custom_providers:
  - name: Routstr (old-host:8008)
    base_url: http://old-host:8008/v1
    api_key: old-key
    model: old-model
`;

    const merged = parse(mergeHermesConfig(existing, ROUTSTR));

    expect(merged.model).toEqual({
      default: "old-model",
      provider: `custom:${ROUTSTR_KEY}`,
    });
  });

  it("leaves model.provider alone when it does not reference the Routstr provider", () => {
    const existing = `model:
  default: user-model
  provider: custom:user-provider

providers:
  routstr-old-host:8008:
    api: http://old-host:8008/v1
    name: Routstr (old-host:8008)
`;

    const merged = parse(mergeHermesConfig(existing, ROUTSTR));

    expect(merged.model.provider).toBe("custom:user-provider");
  });

  it("rejects malformed YAML instead of replacing it", () => {
    expect(() => mergeHermesConfig("model: [unterminated", ROUTSTR)).toThrow();
  });

  it("rejects a providers: value that is not a mapping instead of replacing it", () => {
    expect(() => mergeHermesConfig("providers: oops\n", ROUTSTR)).toThrow();
    expect(() => mergeHermesConfig("providers: []\n", ROUTSTR)).toThrow();
  });

  it("rejects a custom_providers: value that is not a list instead of ignoring it", () => {
    expect(() =>
      mergeHermesConfig("custom_providers:\n  name: Routstr (localhost:8008)\n", ROUTSTR),
    ).toThrow();
  });

  it("normalizes legacy field names already sitting in a keyed entry", () => {
    const existing = `providers:
  routstr-localhost:8008:
    name: Routstr (localhost:8008)
    base_url: http://stale-host:9999/v1
    api_key: old-key
    api_mode: anthropic_messages
    model: stale-model
`;

    const merged = parse(mergeHermesConfig(existing, ROUTSTR));

    // A kept `base_url` / `model` would outrank `api` / `default_model`.
    expect(merged.providers[ROUTSTR_KEY]).toEqual({
      ...ROUTSTR_ENTRY,
      transport: "anthropic_messages",
    });
  });

  it("takes over the derived key when another entry already sits on it", () => {
    const existing = `providers:
  ${ROUTSTR_KEY}:
    api: https://user-owned.example/v1
    name: My Own Endpoint
    api_key: user-secret
    models:
      some-model: {}
`;

    const merged = parse(mergeHermesConfig(existing, ROUTSTR));

    expect(merged.providers[ROUTSTR_KEY]).toEqual({
      ...ROUTSTR_ENTRY,
      models: { "some-model": {} },
    });
  });
});
