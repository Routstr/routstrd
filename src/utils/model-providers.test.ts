import { describe, expect, it } from "bun:test";
import {
  elideNodeLabel,
  formatModelProviders,
  formatNodeProviderCell,
  longPromptRates,
  NODE_LABEL_HEAD,
  NODE_LABEL_MAX,
  NODE_LABEL_TAIL,
  nodeProviderCellWidth,
  PROVIDER_COLUMN_MAX,
  splitNodeUrl,
  truncateMiddle,
  type ModelProviderInfo,
  type ModelWithProviders,
} from "./model-providers";

function provider(partial: Partial<ModelProviderInfo> = {}): ModelProviderInfo {
  return {
    baseUrl: partial.baseUrl ?? "https://routstr.otrta.me/",
    disabled: partial.disabled ?? false,
    pricing: partial.pricing ?? {
      prompt: 0.0002,
      completion: 0.0008,
      request: 0.001,
      max_cost: 446,
      cache: {
        read: 0.00002,
        write: 0,
        readAdvertised: true,
        writeAdvertised: false,
      },
    },
  };
}

function model(partial: Partial<ModelWithProviders> = {}): ModelWithProviders {
  return {
    id: partial.id ?? "deepseek-v4.1-flash-1017",
    name: partial.name,
    description: partial.description,
    context_length: partial.context_length,
    providers: partial.providers ?? [provider()],
    hiddenProviders: partial.hiddenProviders ?? 0,
  };
}

describe("truncateMiddle", () => {
  it("leaves a value that fits untouched", () => {
    const url = "https://routstr.otrta.me/";
    expect(truncateMiddle(url, url.length)).toBe(url);
  });

  it("keeps both ends of an over-long URL, ellipsis in the middle", () => {
    const url = "https://fiscal-cancel-immune-finishing.trycloudflare.com/";
    const out = truncateMiddle(url, 44);
    expect(out.length).toBe(44);
    expect(out).toContain("…");
    expect(out.startsWith("https://fiscal")).toBe(true);
    expect(out.endsWith("cloudflare.com/")).toBe(true);
  });

  it("honours a custom head ratio for tail-heavy values", () => {
    const url = "npub1pxd3pll90t2n8hd6ntcpx27wzr9yws4hspzfxfhg5329qkjnx2aqfmya5a.fips:28080/";
    const out = truncateMiddle(url, 21, 0.4);
    expect(out.length).toBe(21);
    expect(out.startsWith("npub1pxd…")).toBe(true);
    expect(out.endsWith(".fips:28080/")).toBe(true);
  });

  it("elides at the default width", () => {
    const url = `https://${"a".repeat(80)}.example.com/`;
    expect(truncateMiddle(url).length).toBe(PROVIDER_COLUMN_MAX);
  });
});

describe("splitNodeUrl", () => {
  it("splits a node URL at its first dot", () => {
    expect(splitNodeUrl("npub1pxd3pll90t2n8hd6ntcpx27w.fips:28080/")).toEqual({
      label: "npub1pxd3pll90t2n8hd6ntcpx27w",
      tail: ".fips:28080/",
    });
    expect(splitNodeUrl("routstr.cypherpunk.today/")).toEqual({
      label: "routstr",
      tail: ".cypherpunk.today/",
    });
  });

  it("keeps a host without a dot whole and preserves its port", () => {
    expect(splitNodeUrl("localhost")).toEqual({ label: "localhost", tail: "" });
    expect(splitNodeUrl("localhost:8080/")).toEqual({ label: "localhost", tail: ":8080/" });
  });
});

describe("elideNodeLabel", () => {
  const npub = "npub1pxd3pll90t2n8hd6ntcpx27wzr9yws4hspzfxfhg5329qkjnx2aqfmya5a";

  it("elides a long label to a head-heavy window", () => {
    const out = elideNodeLabel(npub);
    expect(out).toBe(`${npub.slice(0, NODE_LABEL_HEAD)}…${npub.slice(-NODE_LABEL_TAIL)}`);
    expect(out).toBe("npub1pxd3…mya5a");
    expect(out.length).toBe(NODE_LABEL_MAX);
  });

  it("leaves a short label alone", () => {
    expect(elideNodeLabel("routstr")).toBe("routstr");
  });

  it("shrinks head-heavy when the column is tighter", () => {
    const out = elideNodeLabel(npub, 8);
    expect(out.length).toBe(8);
    expect(out.startsWith("npub1…")).toBe(true);
  });
});

describe("formatNodeProviderCell", () => {
  const npubUrl = "https://npub1pxd3pll90t2n8hd6ntcpx27wzr9yws4hspzfxfhg5329qkjnx2aqfmya5a.fips:28080/";

  it("elides only the npub body, keeping the host suffix and the port", () => {
    expect(formatNodeProviderCell(npubUrl, "openrouter:Cloudflare")).toBe(
      "npub1pxd3…mya5a.fips:28080/:openrouter:Cloudflare",
    );
  });

  it("does not touch a host that is already readable", () => {
    expect(formatNodeProviderCell("https://routstr.cypherpunk.today/", "openrouter:Cloudflare")).toBe(
      "routstr.cypherpunk.today/:openrouter:Cloudflare",
    );
    expect(formatNodeProviderCell("https://api.example.com", "openai")).toBe("api.example.com:openai");
  });

  it("shrinks the label before it gives up the tail", () => {
    // 40 columns, of which 12 are `.fips:28080/` and 22 the provider.
    expect(formatNodeProviderCell(npubUrl, "openrouter:Cloudflare", 40)).toBe(
      "npub…a.fips:28080/:openrouter:Cloudflare",
    );
  });

  it("does not elide a dotless host when the port and provider fit", () => {
    expect(formatNodeProviderCell("http://localhost:8080/", "openai", 40)).toBe(
      "localhost:8080/:openai",
    );
  });

  it("keeps a dotless host's port visible while shrinking a long label", () => {
    expect(formatNodeProviderCell("http://my-very-long-development-hostname:8080/", "openai", 40)).toBe(
      "my-very-l…tname:8080/:openai",
    );
  });

  it("falls back to eliding the whole cell when not even the tail fits", () => {
    const out = formatNodeProviderCell(npubUrl, "openrouter:Cloudflare", 24);
    expect(out.length).toBe(24);
    expect(out).toContain("…");
    expect(out.endsWith("Cloudflare")).toBe(true);
  });

  it("measures the cell it will actually render", () => {
    expect(nodeProviderCellWidth(npubUrl, "openrouter:Cloudflare")).toBe(49);
    expect(nodeProviderCellWidth("https://routstr.cypherpunk.today/", "openai")).toBe(25 + 7);
  });
});

describe("formatModelProviders", () => {
  it("prints the model header and one table row per provider", () => {
    const out = formatModelProviders(
      model({
        name: "DeepSeek V4.1 Flash 1017",
        description: "deepseek via ccm",
        context_length: 1048576,
        providers: [
          provider({ baseUrl: "https://routstr.eduvietkieu.com/" }),
          provider({ baseUrl: "https://routstr.nostrnative.com/", disabled: true }),
        ],
      }),
    );

    expect(out).toContain(
      "deepseek-v4.1-flash-1017 (DeepSeek V4.1 Flash 1017)",
    );
    expect(out).toContain("  deepseek via ccm");
    expect(out).toContain("  Context: 1,048,576 tokens");
    expect(out).toContain("2 providers, cheapest warm request first");
    expect(out).toContain("Rates in sats per million tokens");
    // Per-token rates render per million tokens.
    expect(out).toContain("200.00");
    expect(out).toContain("800.00");
    expect(out).toContain("20.00");
    expect(out).toContain("https://routstr.eduvietkieu.com/");
    expect(out).toContain("https://routstr.nostrnative.com/");
    expect(out).toContain("✓ enabled");
    expect(out).toContain("✗ disabled");
  });

  it("omits request and max-cost pricing", () => {
    const out = formatModelProviders(model());
    expect(out).not.toContain("Request");
    expect(out).not.toContain("Max cost");
    expect(out).not.toContain("446");
  });

  it("marks enabled and disabled providers", () => {
    const out = formatModelProviders(
      model({
        providers: [
          provider({ baseUrl: "https://on.example/" }),
          provider({ baseUrl: "https://off.example/", disabled: true }),
        ],
      }),
    );
    const on = out.split("\n").find((line) => line.includes("https://on.example/"));
    const off = out.split("\n").find((line) => line.includes("https://off.example/"));
    expect(on?.trimEnd().endsWith("✓")).toBe(true);
    expect(off?.trimEnd().endsWith("✗")).toBe(true);
  });

  it("shows a cache rate only when the node advertised it", () => {
    const out = formatModelProviders(
      model({
        providers: [
          provider({
            baseUrl: "https://advertised.example/",
            pricing: {
              prompt: 0.0002,
              completion: 0.0008,
              request: 0.001,
              max_cost: 0,
              cache: {
                read: 0.00001,
                write: 0.000005,
                readAdvertised: true,
                writeAdvertised: true,
              },
            },
          }),
          provider({
            baseUrl: "https://filled.example/",
            pricing: {
              prompt: 0.0003,
              completion: 0.0009,
              request: 0.001,
              max_cost: 0,
              // The SDK filled both cache rates from the prompt rate.
              cache: {
                read: 0.0003,
                write: 0.0003,
                readAdvertised: false,
                writeAdvertised: false,
              },
            },
          }),
        ],
      }),
    );

    const advertised = out
      .split("\n")
      .find((line) => line.includes("https://advertised.example/"));
    const filled = out
      .split("\n")
      .find((line) => line.includes("https://filled.example/"));
    expect(advertised).toContain("10.00");
    expect(advertised).toContain("5.00");
    // Both cache cells render as "-": the prompt rate is never shown as a
    // cache price.
    expect(filled?.match(/-/g)?.length).toBe(2);
    expect(out).toContain("billed at the prompt rate");
  });

  it("keeps a long provider URL from widening the table", () => {
    const out = formatModelProviders(
      model({
        providers: [
          provider({ baseUrl: "https://routstr.otrta.me/" }),
          provider({
            baseUrl: "https://fiscal-cancel-immune-finishing.trycloudflare.com/",
          }),
        ],
      }),
    );
    for (const line of out.split("\n")) {
      expect(line.length).toBeLessThan(120);
    }
    expect(out).toContain("…");
  });

  it("handles a payload with no providers", () => {
    expect(formatModelProviders(model({ providers: [] }))).toContain(
      "No node serves this model.",
    );
  });

  it("reads an empty provider list with a hidden count as 'only disabled nodes'", () => {
    // The CLI turns a null payload into "Model not found"; a model served
    // only by disabled nodes arrives with an empty list instead, and must not
    // be reported as unserved.
    const out = formatModelProviders(
      model({ providers: [], hiddenProviders: 3 }),
    );

    expect(out).toContain(
      "No enabled node serves this model (3 disabled; pass --all to show them).",
    );
    expect(out).not.toContain("Provider  Prompt");
  });

  it("says how many nodes the default view hides", () => {
    const out = formatModelProviders(
      model({
        providers: [provider({ baseUrl: "https://on.example/" })],
        hiddenProviders: 9,
      }),
    );

    expect(out).toContain("1 provider, cheapest warm request first");
    expect(out).toContain(
      "9 disabled nodes hidden — pass --all to show them",
    );
    // The hidden nodes are not rows: only the enabled one is priced.
    expect(out).not.toContain("https://off.example/");
    expect(out.split("\n").filter((line) => line.includes("https://")).length).toBe(1);
  });

  it("counts hidden nodes in the singular", () => {
    const out = formatModelProviders(
      model({ providers: [provider()], hiddenProviders: 1 }),
    );

    expect(out).toContain("1 disabled node hidden — pass --all to show it");
  });

  it("does not mention disabled nodes when none were hidden", () => {
    const out = formatModelProviders(model());

    expect(out).not.toContain("pass --all");
    // Nothing disabled is on show, so the legend does not advertise a state
    // it never renders.
    expect(out).toContain("  ✓ enabled\n");
    expect(out).not.toContain("✗ disabled");
  });

  it("tolerates a daemon that predates cache pricing", () => {
    const out = formatModelProviders(
      model({
        providers: [
          {
            baseUrl: "https://old-daemon.example/",
            disabled: false,
            pricing: {
              prompt: 0.0002,
              completion: 0.0008,
              request: 0.001,
              max_cost: 1,
            },
          },
        ],
      }),
    );
    expect(out).toContain("https://old-daemon.example/");
    expect(out).toContain("200.00");
  });
});

describe("long-prompt rates", () => {
  const listed = [
    { up_to_tokens: null, prompt: 0.00064, completion: 0.00128 },
    { up_to_tokens: 200_000, prompt: 0.00016, completion: 0.00032 },
    { up_to_tokens: 1_000_000, prompt: 0.00032, completion: 0.00064 },
  ];

  it("each listed set starts where the one before it ends", () => {
    expect(longPromptRates({ sats_pricing_tiers: listed })).toEqual([
      { above: 200_000, prompt: 0.00032, completion: 0.00064 },
      { above: 1_000_000, prompt: 0.00064, completion: 0.00128 },
    ]);
  });

  it("one set of rates, none, or a malformed list counts as none", () => {
    for (const tiers of [undefined, null, [], [listed[0]], [listed[1], { up_to_tokens: null }], [null, null], "x"]) {
      expect(longPromptRates({ sats_pricing_tiers: tiers })).toBeUndefined();
    }
    expect(longPromptRates(null)).toBeUndefined();
  });

  it("are shown under the table, only for the nodes that have them", () => {
    const plain = provider();
    const long = { ...plain, baseUrl: "https://long.example/", pricing: { ...plain.pricing, longPrompts: longPromptRates({ sats_pricing_tiers: listed }) } };
    const out = formatModelProviders(model({ providers: [plain, long] }));
    expect(out).toContain(
      [
        "  Long prompts have other rates, for all tokens of the request:",
        "    https://long.example/",
        "      over 200,000 prompt tokens: Prompt 320.00, Completion 640.00",
        "      over 1,000,000 prompt tokens: Prompt 640.00, Completion 1280.00",
      ].join("\n"),
    );
    expect(formatModelProviders(model({ providers: [plain] }))).not.toContain("Long prompts");
  });
});
