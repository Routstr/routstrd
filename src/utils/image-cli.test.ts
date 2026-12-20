import { describe, expect, test } from "bun:test";
import {
  buildImageRequest,
  decodeImageBase64,
  effectiveFormat,
  extensionFor,
  findUsageRow,
  formatBytes,
  formatFromExtension,
  formatImageModelList,
  formatSats,
  imageModels,
  imageModelRecommendations,
  isImageGenerationModel,
  isStdoutOutput,
  MAX_IMAGE_BYTES,
  normalizeFormat,
  outputPaths,
  parseImagesResponse,
  readCappedBody,
  requiresInputImage,
  satsPerImage,
  selectDefaultImageModel,
  sizeWarnings,
  sniffImageFormat,
  sortImageModelsByRecommendation,
  strippableFields,
  unusedOutputPath,
  withFormatExtension,
  type ImageModel,
  type ImageModelCuration,
} from "./image-cli";

function model(partial: Partial<ImageModel> & { id: string }): ImageModel {
  return {
    architecture: { input_modalities: ["text"], output_modalities: ["image"] },
    sats_pricing: { image_output: 50 },
    enabled: true,
    ...partial,
  };
}

describe("isImageGenerationModel", () => {
  test("accepts a text-to-image model", () => {
    expect(isImageGenerationModel(model({ id: "kling-v4-text-to-image" }))).toBe(
      true,
    );
  });

  test("accepts an edit model that takes a prompt plus a reference image", () => {
    expect(
      isImageGenerationModel(
        model({
          id: "seedream-v4-edit",
          architecture: {
            input_modalities: ["text", "image"],
            output_modalities: ["image"],
          },
        }),
      ),
    ).toBe(true);
  });

  test("rejects a chat model that can also return an image", () => {
    // gpt-5.4-image-2 is driven through /v1/chat/completions with `modalities`;
    // the images API answers it with 400.
    expect(
      isImageGenerationModel(
        model({
          id: "gpt-5.4-image-2",
          architecture: {
            input_modalities: ["text", "image"],
            output_modalities: ["text", "image"],
          },
        }),
      ),
    ).toBe(false);
  });

  test("rejects text-only, embedding, and image-input-only models", () => {
    expect(
      isImageGenerationModel(
        model({
          id: "deepseek-v4.1-flash",
          architecture: {
            input_modalities: ["text"],
            output_modalities: ["text"],
          },
        }),
      ),
    ).toBe(false);
    expect(
      isImageGenerationModel(
        model({
          id: "titan-embed-image-v1",
          architecture: {
            input_modalities: ["text", "image"],
            output_modalities: ["embeddings"],
          },
        }),
      ),
    ).toBe(false);
    expect(
      isImageGenerationModel(
        model({
          id: "upscaler",
          architecture: {
            input_modalities: ["image"],
            output_modalities: ["image"],
          },
        }),
      ),
    ).toBe(false);
  });

  test("skips a disabled model", () => {
    expect(isImageGenerationModel(model({ id: "x", enabled: false }))).toBe(
      false,
    );
  });

  test("treats a missing architecture as not-an-image-model", () => {
    expect(isImageGenerationModel({ id: "x" })).toBe(false);
  });
});

describe("requiresInputImage", () => {
  test("distinguishes text-only from reference-image models", () => {
    expect(requiresInputImage(model({ id: "a" }))).toBe(false);
    expect(
      requiresInputImage(
        model({
          id: "b",
          architecture: {
            input_modalities: ["text", "image"],
            output_modalities: ["image"],
          },
        }),
      ),
    ).toBe(true);
  });
});

describe("imageModels", () => {
  test("keeps only image generators and orders them cheapest first", () => {
    const ids = imageModels([
      model({ id: "expensive", sats_pricing: { image_output: 223.4 } }),
      model({ id: "not-an-image-model", architecture: { output_modalities: ["text"] } }),
      model({ id: "cheap", sats_pricing: { image_output: 18.6 } }),
    ]).map((entry) => entry.id);

    expect(ids).toEqual(["cheap", "expensive"]);
  });

  test("puts an unpriced model after every priced one, then sorts by id", () => {
    const ids = imageModels([
      model({ id: "b-unpriced", sats_pricing: {} }),
      model({ id: "a-unpriced", sats_pricing: {} }),
      model({ id: "priced", sats_pricing: { image_output: 900 } }),
    ]).map((entry) => entry.id);

    expect(ids).toEqual(["priced", "a-unpriced", "b-unpriced"]);
  });
});

describe("selectDefaultImageModel", () => {
  test("prefers a prompt-only model over a cheaper one that needs a reference image", () => {
    // An edit model can be cheaper per image, but a bare prompt cannot drive it.
    const chosen = selectDefaultImageModel([
      model({
        id: "cheap-edit",
        sats_pricing: { image_output: 1 },
        architecture: {
          input_modalities: ["text", "image"],
          output_modalities: ["image"],
        },
      }),
      model({ id: "z-image-turbo", sats_pricing: { image_output: 18.6 } }),
    ]);

    expect(chosen?.id).toBe("z-image-turbo");
  });

  test("falls back to a reference-image model when nothing else exists", () => {
    const chosen = selectDefaultImageModel([
      model({
        id: "edit-only",
        architecture: {
          input_modalities: ["text", "image"],
          output_modalities: ["image"],
        },
      }),
    ]);

    expect(chosen?.id).toBe("edit-only");
  });

  test("returns undefined when the catalogue carries no image model", () => {
    expect(selectDefaultImageModel([])).toBeUndefined();
    expect(
      selectDefaultImageModel([
        model({ id: "chat", architecture: { output_modalities: ["text"] } }),
      ]),
    ).toBeUndefined();
  });
});

describe("image model recommendations", () => {
  const curation: ImageModelCuration = {
    models: ["best", "value"],
    groups: [
      { name: "Best", models: ["best"] },
      { name: "Best value", models: ["value"] },
    ],
  };

  test("ranks recommended models in the document's order and labels them", () => {
    expect([...imageModelRecommendations(curation)]).toEqual([
      ["best", { rank: 0, group: "Best" }],
      ["value", { rank: 1, group: "Best value" }],
    ]);
  });

  test("labels with the first group naming a model and appends group-only ids", () => {
    const ranked = imageModelRecommendations({
      models: ["best"],
      groups: [
        { name: "Best", models: ["best"] },
        { name: "Also best", models: ["best", "extra"] },
      ],
    });
    expect(ranked.get("best")).toEqual({ rank: 0, group: "Best" });
    expect(ranked.get("extra")).toEqual({ rank: 1, group: "Also best" });
  });

  test("ignores malformed entries and an absent curation", () => {
    expect(imageModelRecommendations(undefined).size).toBe(0);
    const ranked = imageModelRecommendations({
      models: ["a", "", 7 as unknown as string, "a"],
      groups: [
        { name: " ", models: ["b"] },
        { name: "G", models: ["a", null as unknown as string] },
      ],
    });
    expect([...ranked]).toEqual([["a", { rank: 0, group: "G" }]]);
  });

  test("sorts recommended models first, then the rest cheapest first", () => {
    const sorted = sortImageModelsByRecommendation(
      [
        model({ id: "cheap-unlisted", sats_pricing: { image_output: 1 } }),
        model({ id: "value", sats_pricing: { image_output: 90 } }),
        model({ id: "best", sats_pricing: { image_output: 200 } }),
        model({ id: "mid-unlisted", sats_pricing: { image_output: 40 } }),
      ],
      curation,
    );
    expect(sorted.map((entry) => entry.id)).toEqual([
      "best",
      "value",
      "cheap-unlisted",
      "mid-unlisted",
    ]);
  });

  test("keeps price ordering when no curation is available", () => {
    const sorted = sortImageModelsByRecommendation([
      model({ id: "expensive", sats_pricing: { image_output: 90 } }),
      model({ id: "cheap", sats_pricing: { image_output: 10 } }),
    ]);
    expect(sorted.map((entry) => entry.id)).toEqual(["cheap", "expensive"]);
  });

  test("the default pick is the first recommended prompt-only model that is served", () => {
    const chosen = selectDefaultImageModel(
      [
        model({ id: "cheap-unlisted", sats_pricing: { image_output: 1 } }),
        model({ id: "value", sats_pricing: { image_output: 90 } }),
        model({ id: "best", sats_pricing: { image_output: 200 } }),
      ],
      curation,
    );
    expect(chosen?.id).toBe("best");
  });

  test("the default pick skips a recommended model that needs a reference image", () => {
    const chosen = selectDefaultImageModel(
      [
        model({
          id: "best",
          architecture: {
            input_modalities: ["text", "image"],
            output_modalities: ["image"],
          },
        }),
        model({ id: "value", sats_pricing: { image_output: 90 } }),
      ],
      curation,
    );
    expect(chosen?.id).toBe("value");
  });

  test("the default pick falls back to cheapest when no recommended id is served", () => {
    const chosen = selectDefaultImageModel(
      [
        model({ id: "cheap-unlisted", sats_pricing: { image_output: 1 } }),
        model({ id: "mid-unlisted", sats_pricing: { image_output: 40 } }),
      ],
      curation,
    );
    expect(chosen?.id).toBe("cheap-unlisted");
  });

  test("lists recommended models first with their group label", () => {
    const lines = formatImageModelList(
      [
        model({ id: "cheap-unlisted", sats_pricing: { image_output: 1 } }),
        model({ id: "best", sats_pricing: { image_output: 200 } }),
        model({ id: "value", sats_pricing: { image_output: 90 } }),
      ],
      curation,
    );
    expect(lines[1]).toContain("GROUP");
    expect(lines[2]).toContain("best");
    expect(lines[2]).toContain("Best");
    expect(lines[3]).toContain("value");
    expect(lines[3]).toContain("Best value");
    expect(lines[4]).toContain("cheap-unlisted");
    expect(lines[4]).toContain("-");
  });
});

describe("satsPerImage", () => {
  test("reads image_output and ignores a missing or non-numeric price", () => {
    expect(satsPerImage(model({ id: "a" }))).toBe(50);
    expect(satsPerImage({ id: "b" })).toBeUndefined();
    expect(
      satsPerImage({ id: "c", sats_pricing: { image_output: Number.NaN } }),
    ).toBeUndefined();
  });
});

describe("buildImageRequest", () => {
  test("sends the minimum for one default-sized image", () => {
    expect(
      buildImageRequest({ model: "kling-v4-text-to-image", prompt: "an apple" }),
    ).toEqual({ model: "kling-v4-text-to-image", prompt: "an apple" });
  });

  test("sends n only when more than one image is asked for", () => {
    expect(
      buildImageRequest({ model: "m", prompt: "p", count: 1 }),
    ).not.toHaveProperty("n");
    expect(buildImageRequest({ model: "m", prompt: "p", count: 3 })).toEqual({
      model: "m",
      prompt: "p",
      n: 3,
    });
  });

  test("sends both a pixel size and a tier as `size`, never `resolution`", () => {
    // OpenAI-compatible upstreams (Venice) reject `resolution` outright; the
    // node rewrites a tier out of `size` for endpoints that charge by it.
    expect(
      buildImageRequest({ model: "m", prompt: "p", size: "1024x1024" }),
    ).toHaveProperty("size", "1024x1024");
    expect(
      buildImageRequest({ model: "m", prompt: "p", size: "2k" }),
    ).toHaveProperty("size", "2K");
    for (const size of ["1024x1024", "2K"]) {
      expect(
        buildImageRequest({ model: "m", prompt: "p", size }),
      ).not.toHaveProperty("resolution");
    }
  });

  test("rejects a size that is neither pixels nor a tier", () => {
    expect(() =>
      buildImageRequest({ model: "m", prompt: "p", size: "big" }),
    ).toThrow(/Invalid --size/);
    expect(() =>
      buildImageRequest({ model: "m", prompt: "p", size: "1024" }),
    ).toThrow(/Invalid --size/);
  });

  test("passes an aspect ratio through lowercased, including auto", () => {
    expect(
      buildImageRequest({ model: "m", prompt: "p", ratio: "16:9" }),
    ).toHaveProperty("aspect_ratio", "16:9");
    expect(
      buildImageRequest({ model: "m", prompt: "p", ratio: "AUTO" }),
    ).toHaveProperty("aspect_ratio", "auto");
  });

  test("rejects a ratio that is not a ratio", () => {
    expect(() =>
      buildImageRequest({ model: "m", prompt: "p", ratio: "wide" }),
    ).toThrow(/Invalid --ratio/);
  });

  test("forwards output_format only when a format is given", () => {
    expect(
      buildImageRequest({ model: "m", prompt: "p", format: "webp" }),
    ).toHaveProperty("output_format", "webp");
    expect(
      buildImageRequest({ model: "m", prompt: "p" }),
    ).not.toHaveProperty("output_format");
  });
});

describe("strippableFields", () => {
  test("drops declared decorations but keeps the prompt, model, and n", () => {
    expect(
      strippableFields({
        model: "m",
        prompt: "p",
        n: 2,
        aspect_ratio: "16:9",
        output_format: "webp",
        size: "1024x1024",
      }),
    ).toEqual(["aspect_ratio", "output_format"]);
  });

  test("drops a resolution tier, which only some upstreams understand", () => {
    expect(strippableFields({ model: "m", prompt: "p", size: "2K" })).toEqual([
      "size",
    ]);
  });

  test("finds nothing to drop in a plain prompt", () => {
    expect(strippableFields({ model: "m", prompt: "p", n: 3 })).toEqual([]);
  });
});

describe("sizeWarnings", () => {
  const kling = model({
    id: "kling-v4-text-to-image",
    image_pricing: { resolutions: ["2K", "4K"], default_resolution: "2K" },
  });

  test("accepts an advertised tier regardless of case", () => {
    expect(sizeWarnings(kling, "2k")).toEqual([]);
    expect(sizeWarnings(kling, "4K")).toEqual([]);
  });

  test("warns about an unadvertised tier", () => {
    expect(sizeWarnings(kling, "1K")).toEqual([
      "kling-v4-text-to-image advertises 2K, 4K — '1K' may be rejected upstream.",
    ]);
  });

  test("says nothing for pixel sizes, a model without tiers, or no model", () => {
    expect(sizeWarnings(kling, "1024x1024")).toEqual([]);
    expect(sizeWarnings(model({ id: "no-tiers" }), "4K")).toEqual([]);
    expect(sizeWarnings(undefined, "4K")).toEqual([]);
  });
});

describe("parseImagesResponse", () => {
  test("reads base64 bodies and URLs", () => {
    expect(
      parseImagesResponse({
        created: 1,
        data: [{ b64_json: "AAAA" }, { url: "https://example.test/a.png" }],
      }),
    ).toEqual([
      { kind: "base64", data: "AAAA" },
      { kind: "url", url: "https://example.test/a.png" },
    ]);
  });

  test("reads the aliases some providers use", () => {
    expect(parseImagesResponse({ data: [{ b64: "BBBB" }] })).toEqual([
      { kind: "base64", data: "BBBB" },
    ]);
    expect(
      parseImagesResponse({ data: [{ image_url: "https://example.test/b.png" }] }),
    ).toEqual([{ kind: "url", url: "https://example.test/b.png" }]);
  });

  test("unwraps the proxy's nested all-providers-failed error", () => {
    // This is the exact body a chat request to an image model returns; without
    // unwrapping, the CLI printed "[object Object]".
    expect(() =>
      parseImagesResponse({
        error: {
          type: "all_providers_failed",
          message: "Model 'kling-v4-text-to-image' requires the images API",
          errors: [],
        },
      }),
    ).toThrow("Model 'kling-v4-text-to-image' requires the images API");
  });

  test("unwraps a plain string error", () => {
    expect(() => parseImagesResponse({ error: "prompt rejected" })).toThrow(
      "prompt rejected",
    );
  });

  test("rejects an empty data array, a non-envelope, and an entry with no image", () => {
    expect(() => parseImagesResponse({ data: [] })).toThrow(/no images/);
    expect(() => parseImagesResponse("nope")).toThrow(/unexpected images payload/);
    expect(() => parseImagesResponse({ data: [{}] })).toThrow(
      /neither 'b64_json' nor 'url'/,
    );
  });
});

describe("formats and output paths", () => {
  test("normalizes jpg and rejects anything else", () => {
    expect(normalizeFormat("JPG")).toBe("jpeg");
    expect(normalizeFormat(".webp")).toBe("webp");
    expect(normalizeFormat("gif")).toBeUndefined();
    expect(extensionFor("jpeg")).toBe("jpg");
  });

  test("an explicit --format wins over the output extension", () => {
    expect(effectiveFormat({ requested: "png", output: "cat.webp" })).toBe("png");
  });

  test("takes the format from the output extension, defaulting to png", () => {
    expect(effectiveFormat({ output: "cat.webp" })).toBe("webp");
    expect(effectiveFormat({ output: "cat.jpg" })).toBe("jpeg");
    expect(effectiveFormat({})).toBe("png");
    expect(effectiveFormat({ output: "cat" })).toBe("png");
  });

  test("rejects an unknown --format", () => {
    expect(() => effectiveFormat({ requested: "gif" })).toThrow(/Invalid --format/);
  });

  test("names a fresh file in the working directory by timestamp", () => {
    const paths = outputPaths({
      count: 1,
      format: "png",
      now: new Date(2026, 10, 22, 6, 45, 12),
    });
    expect(paths).toEqual(["rout-image-20261122-064512.png"]);
  });

  test("keeps a given file name and adds a missing extension", () => {
    const now = new Date(2026, 10, 22, 6, 45, 12);
    expect(outputPaths({ output: "cat.png", count: 1, format: "png", now })).toEqual([
      "cat.png",
    ]);
    expect(outputPaths({ output: "cat", count: 1, format: "webp", now })).toEqual([
      "cat.webp",
    ]);
  });

  test("numbers several images instead of overwriting one file", () => {
    const now = new Date(2026, 10, 22, 6, 45, 12);
    expect(
      outputPaths({ output: "cat.png", count: 3, format: "png", now }),
    ).toEqual(["cat-1.png", "cat-2.png", "cat-3.png"]);
    expect(outputPaths({ count: 2, format: "jpeg", now })).toEqual([
      "rout-image-20261122-064512-1.jpg",
      "rout-image-20261122-064512-2.jpg",
    ]);
  });

  test("writes into a directory target, named or by trailing slash", () => {
    const now = new Date(2026, 10, 22, 6, 45, 12);
    expect(
      outputPaths({ output: "out/", count: 1, format: "png", now }),
    ).toEqual(["out/rout-image-20261122-064512.png"]);
    expect(
      outputPaths({
        output: "out",
        outputIsDirectory: true,
        count: 2,
        format: "png",
        now,
      }),
    ).toEqual([
      "out/rout-image-20261122-064512-1.png",
      "out/rout-image-20261122-064512-2.png",
    ]);
  });

  test("reads a format out of a path and rewrites the extension", () => {
    expect(formatFromExtension("cat.png")).toBe("png");
    expect(formatFromExtension("cat.JPG")).toBe("jpeg");
    expect(formatFromExtension("cat")).toBeUndefined();
    // Numbering survives the swap: `-o cat.png -n 2` is cat-1.webp, cat-2.webp.
    expect(withFormatExtension("cat-2.png", "webp")).toBe("cat-2.webp");
    expect(withFormatExtension("out/cat.jpg", "png")).toBe("out/cat.png");
    expect(withFormatExtension("cat", "webp")).toBe("cat.webp");
  });

  test("recognizes the stdout target", () => {
    expect(isStdoutOutput("-")).toBe(true);
    expect(isStdoutOutput("out.png")).toBe(false);
    expect(isStdoutOutput(undefined)).toBe(false);
  });
});

describe("sniffImageFormat", () => {
  const bytes = (...values: number[]) => new Uint8Array(values);

  test("recognizes png, jpeg, and webp magic numbers", () => {
    expect(sniffImageFormat(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d))).toBe("png");
    expect(sniffImageFormat(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("jpeg");
    expect(
      sniffImageFormat(
        new Uint8Array([
          0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
          0x56, 0x50, 0x38,
        ]),
      ),
    ).toBe("webp");
  });

  test("returns undefined for content it cannot identify", () => {
    expect(sniffImageFormat(bytes(0x47, 0x49, 0x46, 0x38))).toBeUndefined();
    expect(sniffImageFormat(new Uint8Array())).toBeUndefined();
    expect(sniffImageFormat(bytes(0x52, 0x49, 0x46, 0x46))).toBeUndefined();
  });
});

describe("formatting", () => {
  test("renders bytes and sats", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(5_379_173)).toBe("5.1 MB");
    expect(formatSats(203.175)).toBe("203.175 sats");
    expect(formatSats(undefined)).toBe("price unknown");
  });

  test("lists image models cheapest first with their tiers", () => {
    const lines = formatImageModelList([
      model({
        id: "kling-v4-text-to-image",
        sats_pricing: { image_output: 223.396 },
        image_pricing: { resolutions: ["2K", "4K"] },
      }),
      model({ id: "z-image-turbo", sats_pricing: { image_output: 18.616 } }),
      model({
        id: "gpt-5.4-image-2",
        architecture: { output_modalities: ["text", "image"] },
      }),
    ]);

    expect(lines[0]).toBe("2 image models in the provider catalogue:");
    expect(lines[1]).toContain("MODEL");
    expect(lines[2]).toContain("z-image-turbo");
    expect(lines[2]).toContain("18.62");
    expect(lines[2]).toContain("text->image");
    expect(lines[3]).toContain("kling-v4-text-to-image");
    expect(lines[3]).toContain("2K, 4K");
    // The chat model that also emits images is not an images-API model.
    expect(lines.join("\n")).not.toContain("gpt-5.4-image-2");
  });

  test("says so when the catalogue has no image model", () => {
    expect(formatImageModelList([])).toEqual([
      "No image models found in the provider catalogue.",
    ]);
  });
});

describe("findUsageRow", () => {
  const rows = [
    { timestamp: 1000, modelId: "z-image-turbo", satsCost: 18.616, baseUrl: "https://a/" },
    { timestamp: 5000, modelId: "z-image-turbo", satsCost: 19.1, baseUrl: "https://b/" },
    { timestamp: 6000, modelId: "kling-v4-text-to-image", satsCost: 223.4 },
  ];

  test("returns the newest row for the model at or after the start", () => {
    expect(findUsageRow(rows, "z-image-turbo", 4500)).toEqual({
      timestamp: 5000,
      modelId: "z-image-turbo",
      satsCost: 19.1,
      baseUrl: "https://b/",
      requestId: undefined,
    });
  });

  test("ignores older rows and other models", () => {
    expect(findUsageRow(rows, "z-image-turbo", 4500)?.timestamp).toBe(5000);
    expect(findUsageRow(rows, "kling-v4-text-to-image", 0)?.satsCost).toBe(223.4);
    expect(findUsageRow(rows, "seedream-5-5", 0)).toBeUndefined();
  });

  test("widens the cutoff by a second for clock skew, but not more", () => {
    expect(findUsageRow(rows, "z-image-turbo", 5500)?.timestamp).toBe(5000);
    expect(findUsageRow(rows, "z-image-turbo", 6500)).toBeUndefined();
  });

  test("tolerates a non-array payload and junk rows", () => {
    expect(findUsageRow(undefined, "x", 0)).toBeUndefined();
    expect(findUsageRow({}, "x", 0)).toBeUndefined();
    expect(findUsageRow([null, "row", { modelId: "x" }], "x", 0)).toBeUndefined();
  });
});

describe("decodeImageBase64", () => {
  test("decodes bytes within the limit", () => {
    const bytes = decodeImageBase64(Buffer.from("abcd").toString("base64"), 4);
    expect(new TextDecoder().decode(bytes)).toBe("abcd");
  });

  test("refuses decoded bytes over the limit before decoding", () => {
    const encoded = Buffer.from("abcdefgh").toString("base64");
    expect(() => decodeImageBase64(encoded, 4)).toThrow(/larger than 4 B/);
  });

  test("accounts for base64 padding at the boundary", () => {
    // Three bytes encode without padding; four encode with one `=`.
    expect(() => decodeImageBase64("YWJj", 4)).not.toThrow();
    expect(() => decodeImageBase64(Buffer.from("abcd").toString("base64"), 4)).not.toThrow();
    expect(() => decodeImageBase64(Buffer.from("abcde").toString("base64"), 4)).toThrow(
      /larger than 4 B/,
    );
  });

  test("ignores MIME whitespace and trailing padding when sizing", () => {
    const encoded = Buffer.from("abcd").toString("base64"); // 4 bytes, 2 `=`
    const wrapped = `${encoded}\r\n`;
    expect(new TextDecoder().decode(decodeImageBase64(wrapped, 4))).toBe("abcd");
    // A trailing newline must not hide the padding and inflate the estimate
    // past the limit, while an over-limit body still throws.
    expect(() => decodeImageBase64(wrapped, 3)).toThrow(/larger than 3 B/);
  });

  test("shares MAX_IMAGE_BYTES as the ceiling for both image paths", () => {
    expect(MAX_IMAGE_BYTES).toBe(64 * 1024 * 1024);
  });

  test("defaults to the shared 64 MB ceiling", () => {
    // String-shaped stand-in large enough to exceed the default limit, so the
    // default parameter is exercised without allocating 90 MB in the suite.
    const huge = {
      length: Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4,
      charCodeAt: () => 0x41, // 'A'
    } as unknown as string;
    expect(() => decodeImageBase64(huge)).toThrow(/larger than 64\.0 MB/);
  });
});

describe("unusedOutputPath", () => {
  test("keeps a free path unchanged", () => {
    expect(unusedOutputPath("cat.webp", () => false)).toBe("cat.webp");
  });

  test("numbers the stem when the path is taken", () => {
    const taken = new Set(["cat.webp", "cat-1.webp"]);
    expect(unusedOutputPath("cat.webp", (path) => taken.has(path))).toBe(
      "cat-2.webp",
    );
  });

  test("preserves a multi-dot directory path", () => {
    const taken = new Set(["/tmp/my.dir/cat.webp"]);
    expect(unusedOutputPath("/tmp/my.dir/cat.webp", (path) => taken.has(path))).toBe(
      "/tmp/my.dir/cat-1.webp",
    );
  });
});

describe("readCappedBody", () => {
  const streamOf = (chunks: number[][]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
        controller.close();
      },
    });

  test("joins the chunks it is given", async () => {
    const bytes = await readCappedBody(streamOf([[1, 2], [3], [4, 5, 6]]), MAX_IMAGE_BYTES);
    expect([...bytes]).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("returns nothing for an empty body", async () => {
    expect((await readCappedBody(streamOf([]), MAX_IMAGE_BYTES)).length).toBe(0);
  });

  test("stops mid-stream instead of buffering past the limit", async () => {
    // The guard has to fire *while* reading: a provider that streams without end
    // must not be able to fill memory before the size is known.
    const error = await readCappedBody(
      streamOf([[1, 1, 1], [2, 2, 2], [3, 3, 3]]),
      4,
    ).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("larger than 4 B");
  });

  test("accepts a body exactly at the limit", async () => {
    const bytes = await readCappedBody(streamOf([[1, 2], [3, 4]]), 4);
    expect([...bytes]).toEqual([1, 2, 3, 4]);
  });
});
