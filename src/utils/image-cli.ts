/**
 * `routstrd image` helpers: catalogue filtering, request shaping, response
 * decoding, output naming and rendering.
 *
 * Image models are not chat models. They live behind the provider nodes'
 * OpenAI-compatible `POST /v1/images/generations`, and a chat request to one is
 * answered with `400 ... requires the images API`. They are also absent from the
 * daemon's `/v1/models` list, which is the curated routstr21 set: an image model
 * appears only in the provider inventory, i.e. `GET /models?all=true`, the same
 * catalogue `routstrd models --all` prints. A model can therefore be routable
 * while no client that enumerates models ever sees it, which is why the command
 * reads the inventory instead of the model list.
 */

import { describeApiError } from "./api-error";

/** One model as it appears in the daemon's provider inventory. */
export type ImageModel = {
  id: string;
  name?: string;
  description?: string;
  architecture?: {
    modality?: string;
    input_modalities?: string[];
    output_modalities?: string[];
  };
  sats_pricing?: {
    image_output?: number;
    request?: number;
    max_cost?: number;
  };
  image_pricing?: {
    resolutions?: string[];
    default_resolution?: string | null;
  } | null;
  enabled?: boolean;
};

/**
 * The curated image-model recommendation document, as the daemon serves it.
 *
 * `models` is the ranked list — best first — and doubles as the membership
 * set: a model is recommended when it appears here. `groups` only labels those
 * ids for display ("Best", "Cheapest", …). Recommending is ranking, never
 * restriction: every image model in the catalogue stays requestable.
 */
export type ImageModelCuration = {
  models: string[];
  groups: Array<{ name: string; models: string[] }>;
};

/** Where a recommended model ranks and the group that labels it. */
export type ImageModelRecommendation = { rank: number; group?: string };

/** An image decoded from the response, before it is written anywhere. */
export type DecodedImage =
  | { kind: "base64"; data: string }
  | { kind: "url"; url: string };

/** Raised when a response is not the images envelope this command can read. */
export class ImageResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageResponseError";
  }
}

const IMAGE_OUTPUT = "image";
const TEXT_OUTPUT = "text";
const OUTPUT_FORMATS = ["png", "jpeg", "webp"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

/** Resolution tiers image models advertise (`--size 2K`) rather than pixels. */
const RESOLUTION_TIER = /^\d+(?:\.\d+)?K$/i;
const PIXEL_SIZE = /^\d+x\d+$/i;
const ASPECT_RATIO = /^(?:\d+(?:\.\d+)?:\d+(?:\.\d+)?|auto)$/i;
const KNOWN_EXTENSION = /\.(png|jpe?g|webp)$/i;

/**
 * Whether a model generates images from a prompt.
 *
 * Output-modality `image` alone is not enough, for two reasons. Chat models such
 * as `gpt-5.4-image-2` list `["text", "image"]` and are driven through
 * `/v1/chat/completions` with `modalities`, so they are excluded here rather than
 * failing upstream. Image-only-input models such as Venice's `upscaler` list
 * `image -> image` and cannot be prompted at all, so they are excluded too: a
 * text prompt is the one input this command can supply.
 */
export function isImageGenerationModel(model: ImageModel): boolean {
  if (model.enabled === false) return false;
  const outputs = model.architecture?.output_modalities;
  if (!Array.isArray(outputs) || !outputs.includes(IMAGE_OUTPUT)) return false;
  if (outputs.includes(TEXT_OUTPUT)) return false;
  const inputs = model.architecture?.input_modalities;
  if (Array.isArray(inputs) && !inputs.includes("text")) return false;
  return true;
}

/** True when the model needs a reference image, so a prompt alone is not enough. */
export function requiresInputImage(model: ImageModel): boolean {
  const inputs = model.architecture?.input_modalities;
  return Array.isArray(inputs) && inputs.includes("image");
}

/** Every image-generating model in the inventory, cheapest first. */
export function imageModels(models: ImageModel[]): ImageModel[] {
  return models.filter(isImageGenerationModel).sort(compareByPrice);
}

/** Sats the node bills for one generated image, if it advertises a price. */
export function satsPerImage(model: ImageModel): number | undefined {
  const imageOutput = model.sats_pricing?.image_output;
  return typeof imageOutput === "number" && Number.isFinite(imageOutput)
    ? imageOutput
    : undefined;
}

/**
 * Price ordering, with an unpriced model last.
 *
 * `image_output` is what a node bills per image, so it is the honest comparison
 * between image models; `max_cost` would mostly compare their worst-case
 * completion budget and rank an expensive model cheap. Ties fall back to the id
 * so the default pick is stable across runs.
 */
function compareByPrice(a: ImageModel, b: ImageModel): number {
  const left = satsPerImage(a) ?? Number.POSITIVE_INFINITY;
  const right = satsPerImage(b) ?? Number.POSITIVE_INFINITY;
  if (left !== right) return left - right;
  return a.id.localeCompare(b.id);
}

/**
 * The model `routstrd image` calls when `--model` is not given.
 *
 * An advertised recommendation wins: the first recommended model the catalogue
 * actually serves is the one the curation names as best, so a curated list
 * changes the default rather than only the table. Text-to-image only — a
 * `text+image->image` entry can require a reference image the prompt does not
 * provide. With no curation, or when none of its ids is served, the cheapest
 * prompt-only model wins, so the default is still the least surprising thing to
 * spend sats on.
 */
export function selectDefaultImageModel(
  models: ImageModel[],
  curation?: ImageModelCuration,
): ImageModel | undefined {
  const candidates = imageModels(models);
  const promptOnly = candidates.filter((model) => !requiresInputImage(model));
  const promptOnlyById = new Map(promptOnly.map((model) => [model.id, model]));
  for (const id of recommendedImageModelIds(curation)) {
    const recommended = promptOnlyById.get(id);
    if (recommended) return recommended;
  }
  return promptOnly[0] ?? candidates[0];
}

/**
 * Rank and label the ids a curation document recommends.
 *
 * `models` fixes the order and the membership. A group is a label on ids the
 * list already ranks, never a second ranking source; the first group naming a
 * model is the label shown. Ids that reach only through a group (a curation
 * document being edited) are appended in group order so they still rank.
 * Malformed entries are skipped rather than failing the whole read: this is a
 * display ordering over already-validated catalogue rows.
 */
export function imageModelRecommendations(
  curation: ImageModelCuration | undefined,
): Map<string, ImageModelRecommendation> {
  const ranked = new Map<string, ImageModelRecommendation>();
  if (!curation) return ranked;
  let nextRank = 0;
  for (const id of curation.models ?? []) {
    if (typeof id !== "string") continue;
    const key = id.trim();
    if (!key || ranked.has(key)) continue;
    ranked.set(key, { rank: nextRank++ });
  }
  for (const group of curation.groups ?? []) {
    const name = typeof group?.name === "string" ? group.name.trim() : "";
    if (!name || !Array.isArray(group?.models)) continue;
    for (const id of group.models) {
      if (typeof id !== "string") continue;
      const key = id.trim();
      if (!key) continue;
      const existing = ranked.get(key);
      if (existing) {
        if (existing.group === undefined) existing.group = name;
        continue;
      }
      ranked.set(key, { rank: nextRank++, group: name });
    }
  }
  return ranked;
}

/** Recommended model ids in ranked order, as the curation names them. */
function recommendedImageModelIds(
  curation: ImageModelCuration | undefined,
): string[] {
  return [...imageModelRecommendations(curation)]
    .sort(([, left], [, right]) => left.rank - right.rank)
    .map(([id]) => id);
}

/**
 * The catalogue in display order: recommended models first (best first), then
 * everything else cheapest first.
 *
 * The recommended entries are the curation's order, not the price order —
 * that is what "recommended" means — while the unrecommended remainder keeps
 * the price ordering `imageModels` gives.
 */
export function sortImageModelsByRecommendation(
  models: ImageModel[],
  curation?: ImageModelCuration,
): ImageModel[] {
  const candidates = imageModels(models);
  const ranked = imageModelRecommendations(curation);
  if (ranked.size === 0) return candidates;
  return [...candidates].sort((a, b) => {
    const left = ranked.get(a.id)?.rank ?? Number.POSITIVE_INFINITY;
    const right = ranked.get(b.id)?.rank ?? Number.POSITIVE_INFINITY;
    if (left !== right) return left - right;
    return compareByPrice(a, b);
  });
}

export type ImageRequestOptions = {
  model: string;
  prompt: string;
  count?: number;
  size?: string;
  ratio?: string;
  format?: OutputFormat;
};

/**
 * Translate the command's flags into an images-API body.
 *
 * `--size` accepts either pixels (`1024x1024`) or a resolution tier (`2K`), and
 * both are sent as `size` — never as `resolution`. This is the portable spelling:
 * OpenAI-compatible upstreams (Venice, which serves Kling and most of the
 * catalogue) validate `size` as a closed enum of DALL·E-style dimensions and
 * reject any other key with `Unrecognized key(s) in object: 'resolution'`.
 * routstr-core reads a tier out of `size` and rewrites it as an endpoint's
 * `resolution` where the endpoint describes one (OpenRouter-backed models such
 * as Riverflow), so the tier still reaches models that can charge for it.
 *
 * `n` is only sent when more than one image was asked for: models that generate
 * exactly one image reject or ignore `n`, and omitting it keeps the common case
 * free of provider-specific limits.
 */
export function buildImageRequest(
  options: ImageRequestOptions,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: options.model,
    prompt: options.prompt,
  };

  const count = options.count ?? 1;
  if (count > 1) body.n = count;

  if (options.size !== undefined) {
    const size = options.size.trim();
    if (PIXEL_SIZE.test(size)) {
      body.size = size;
    } else if (RESOLUTION_TIER.test(size)) {
      body.size = size.toUpperCase();
    } else {
      throw new Error(
        `Invalid --size '${options.size}': use pixels (1024x1024) or a resolution tier (1K, 2K, 4K).`,
      );
    }
  }

  if (options.ratio !== undefined) {
    const ratio = options.ratio.trim();
    if (!ASPECT_RATIO.test(ratio)) {
      throw new Error(
        `Invalid --ratio '${options.ratio}': use a ratio such as 16:9, 9:16, or 1:1.`,
      );
    }
    body.aspect_ratio = ratio.toLowerCase();
  }

  if (options.format !== undefined) body.output_format = options.format;

  return body;
}

/**
 * Fields to drop when the provider rejects a decorated request.
 *
 * What a model accepts is a property of the upstream behind the node, not of
 * the catalogue: Kling advertises 2K/4K tiers and still answers `size: "2K"`
 * with `Invalid enum value`, while `output_format` works though nothing
 * advertises it. So the command sends what was asked for and, on a 400/422,
 * retries once without the decorations — a rejected request is never billed, so
 * the retry costs a round trip and not sats.
 *
 * A pixel `size` is never dropped: the caller named exact dimensions, and
 * silently producing a different shape would be worse than the error.
 */
export function strippableFields(body: Record<string, unknown>): string[] {
  const fields: string[] = [];
  if (body.aspect_ratio !== undefined) fields.push("aspect_ratio");
  if (body.output_format !== undefined) fields.push("output_format");
  if (typeof body.size === "string" && RESOLUTION_TIER.test(body.size)) {
    fields.push("size");
  }
  return fields;
}

/**
 * Warnings for flags the selected model probably cannot honour.
 *
 * The inventory advertises the resolution tiers each model charges for, so a
 * mismatched `--size 4K` can be reported before spending sats rather than after
 * an upstream 400. Models that publish no tiers are not judged.
 */
export function sizeWarnings(
  model: ImageModel | undefined,
  size: string | undefined,
): string[] {
  if (!model || size === undefined) return [];
  const value = size.trim();
  if (!RESOLUTION_TIER.test(value)) return [];
  const advertised = model.image_pricing?.resolutions ?? [];
  if (advertised.length === 0) return [];
  const requested = value.toUpperCase();
  if (advertised.some((entry) => entry.toUpperCase() === requested)) return [];
  return [
    `${model.id} advertises ${advertised.join(", ")} — '${requested}' may be rejected upstream.`,
  ];
}

/** Read the images envelope, keeping base64 bodies un-decoded until they are written. */
export function parseImagesResponse(payload: unknown): DecodedImage[] {
  if (!isRecord(payload)) {
    throw new ImageResponseError("The daemon returned an unexpected images payload.");
  }

  const error = payload.error;
  if (error !== undefined && error !== null) {
    throw new ImageResponseError(
      describeApiError(error, "The images API returned an error."),
    );
  }

  const data = payload.data;
  if (!Array.isArray(data) || data.length === 0) {
    throw new ImageResponseError(
      "The images API returned no images (empty 'data' array).",
    );
  }

  const images: DecodedImage[] = [];
  for (const [index, entry] of data.entries()) {
    if (!isRecord(entry)) {
      throw new ImageResponseError(
        `Image ${index + 1} is not an object; the response is not an images envelope.`,
      );
    }
    const b64 = entry.b64_json ?? entry.b64;
    if (typeof b64 === "string" && b64.length > 0) {
      images.push({ kind: "base64", data: b64 });
      continue;
    }
    const url = entry.url ?? entry.image_url;
    if (typeof url === "string" && url.length > 0) {
      images.push({ kind: "url", url });
      continue;
    }
    throw new ImageResponseError(
      `Image ${index + 1} carries neither 'b64_json' nor 'url'.`,
    );
  }
  return images;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize a user- or path-supplied extension to an images-API format. */
export function normalizeFormat(raw: string): OutputFormat | undefined {
  const value = raw.trim().toLowerCase().replace(/^\./, "");
  if (value === "jpg") return "jpeg";
  return OUTPUT_FORMATS.includes(value as OutputFormat)
    ? (value as OutputFormat)
    : undefined;
}

/** The format a path's extension implies, if it names one this command writes. */
export function formatFromExtension(path: string): OutputFormat | undefined {
  const extension = path.match(KNOWN_EXTENSION)?.[0];
  return extension ? normalizeFormat(extension) : undefined;
}

/**
 * Swap a path's extension for a format's, keeping any numbering.
 *
 * `cheap.png` becomes `cheap.webp`, `cat-2.png` becomes `cat-2.webp`.
 * Used when the provider's bytes disagree with the name the caller asked for.
 */
export function withFormatExtension(
  path: string,
  format: OutputFormat,
): string {
  const extension = extensionFor(format);
  return KNOWN_EXTENSION.test(path)
    ? path.replace(KNOWN_EXTENSION, `.${extension}`)
    : `${path}.${extension}`;
}

/**
 * The format actually written.
 *
 * An explicit `--format` wins; otherwise the output file's extension decides, so
 * `-o cat.webp` writes WebP without repeating the flag. A model that returns a
 * URL serves whatever it serves, so `png` is only the default name.
 */
export function effectiveFormat(options: {
  requested?: string;
  output?: string;
}): OutputFormat {
  if (options.requested !== undefined) {
    const requested = normalizeFormat(options.requested);
    if (!requested) {
      throw new Error(
        `Invalid --format '${options.requested}': use png, jpeg, or webp.`,
      );
    }
    return requested;
  }
  const extension = options.output?.match(KNOWN_EXTENSION)?.[1];
  if (extension) {
    const normalized = normalizeFormat(extension);
    if (normalized) return normalized;
  }
  return "png";
}

/** File extension for a format, using the conventional `jpg` for `jpeg`. */
export function extensionFor(format: OutputFormat): string {
  return format === "jpeg" ? "jpg" : format;
}

function matchesAt(bytes: Uint8Array, offset: number, signature: number[]): boolean {
  return signature.every((value, index) => bytes[offset + index] === value);
}

/**
 * The container the bytes actually are, judged by their magic number.
 *
 * Naming an image is a promise about its content, and the provider gets the last
 * word: Recraft returned WebP for every request while `output_format` was absent
 * from the body, so a file called `apple.png` was WebP — an extension that lies
 * breaks viewers, uploads, and anything that trusts the suffix. Sniffing the
 * container keeps the name honest; `undefined` means "not one of ours" (an
 * unknown or truncated body), and the caller keeps the requested format.
 */
export function sniffImageFormat(bytes: Uint8Array): OutputFormat | undefined {
  if (matchesAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47])) return "png";
  if (matchesAt(bytes, 0, [0xff, 0xd8, 0xff])) return "jpeg";
  if (
    matchesAt(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    matchesAt(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  ) {
    return "webp";
  }
  return undefined;
}

export const STDOUT_OUTPUT = "-";

/** True when `--output` asks for the bytes on stdout instead of a file. */
export function isStdoutOutput(output: string | undefined): boolean {
  return output === STDOUT_OUTPUT;
}

export function outputStamp(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

export type OutputPathOptions = {
  /** `--output`; undefined means "a fresh name in the current directory". */
  output?: string;
  count: number;
  format: OutputFormat;
  now: Date;
  /** Whether `--output` names an existing directory. */
  outputIsDirectory?: boolean;
};

/**
 * Where each image is written.
 *
 * A single image keeps the exact path it was given (an extension is added when
 * the name has none). Several images get `-1`, `-2`, … before the extension
 * rather than overwriting one file, and a directory target receives the default
 * `rout-image-<timestamp>` name instead of requiring one.
 */
export function outputPaths(options: OutputPathOptions): string[] {
  const extension = extensionFor(options.format);
  const count = Math.max(1, options.count);
  const numbered = (base: string, index: number) =>
    count === 1 ? `${base}.${extension}` : `${base}-${index + 1}.${extension}`;

  const output = options.output;
  if (output && (output.endsWith("/") || options.outputIsDirectory)) {
    const directory = output.replace(/\/+$/, "");
    const base = `${directory}/rout-image-${outputStamp(options.now)}`;
    return Array.from({ length: count }, (_, index) =>
      numbered(base, index),
    );
  }

  if (!output) {
    const base = `rout-image-${outputStamp(options.now)}`;
    return Array.from({ length: count }, (_, index) => numbered(base, index));
  }

  if (count === 1) {
    return [KNOWN_EXTENSION.test(output) ? output : `${output}.${extension}`];
  }

  const extensionMatch = output.match(KNOWN_EXTENSION);
  const base = extensionMatch
    ? output.slice(0, output.length - extensionMatch[0].length)
    : output;
  return Array.from({ length: count }, (_, index) =>
    numbered(base, index),
  );
}

/**
 * A path that does not exist yet, numbering the stem when `path` is taken.
 *
 * Used when the written name is *derived* rather than the one the caller typed
 * (`cat.png` corrected to `cat.webp` because the provider answered WebP): an
 * explicit `-o` may overwrite what it names, but a name this command invented
 * must never destroy an unrelated file that happens to match it.
 */
export function unusedOutputPath(
  path: string,
  exists: (candidate: string) => boolean,
): string {
  if (!exists(path)) return path;
  const match = path.match(KNOWN_EXTENSION);
  const base = match ? path.slice(0, path.length - match[0].length) : path;
  const extension = match ? match[0] : "";
  for (let index = 1; ; index++) {
    const candidate = `${base}-${index}${extension}`;
    if (!exists(candidate)) return candidate;
  }
}

/** Human-readable byte count for the summary line. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Ceiling on an image fetched from a URL.
 *
 * The URL comes from the provider node, so its size is not this process's to
 * trust: a node that streams without end would otherwise be read into memory
 * until the CLI dies. 64 MB is far above any catalogue model's output (a 4K
 * PNG is a few megabytes) and low enough to fail fast.
 */
export const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

const BASE64_PADDING = 0x3d; // '='

function isBase64Whitespace(code: number): boolean {
  return (
    code === 0x20 || // space
    code === 0x09 || // tab
    code === 0x0a || // LF
    code === 0x0d || // CR
    code === 0x0b || // VT
    code === 0x0c // FF
  );
}

/**
 * Decode one inline base64 image under the same ceiling as a fetched image.
 *
 * A provider controls the base64 string in the response body, so decoding it
 * blindly allocates a second copy of however many bytes it chose to send. The
 * encoded length is checked to estimate the decoded size *before* allocating,
 * so the URL and inline paths share one limit (`MAX_IMAGE_BYTES`). Whitespace
 * (a MIME-wrapped body) is ignored and trailing padding is still counted.
 *
 * The returned array views the decoded Buffer instead of copying it, so a
 * near-limit image does not allocate the decoded bytes twice.
 */
export function decodeImageBase64(
  data: string,
  limit: number = MAX_IMAGE_BYTES,
): Uint8Array {
  let end = data.length;
  while (end > 0 && isBase64Whitespace(data.charCodeAt(end - 1))) end--;
  let padding = 0;
  if (end > 0 && data.charCodeAt(end - 1) === BASE64_PADDING) {
    padding = end > 1 && data.charCodeAt(end - 2) === BASE64_PADDING ? 2 : 1;
  }
  let chars = 0;
  for (let index = 0; index < end; index++) {
    if (!isBase64Whitespace(data.charCodeAt(index))) chars++;
  }
  const decodedSize = Math.floor((chars * 3) / 4) - padding;
  if (decodedSize > limit) {
    throw new Error(
      `The inline image is larger than ${formatBytes(limit)}; refusing to decode it.`,
    );
  }
  const buffer = Buffer.from(data, "base64");
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/**
 * Read a response body, refusing to buffer more than `limit` bytes.
 *
 * Chunked rather than `arrayBuffer()`d: the point is to stop *while* streaming,
 * not to notice afterwards. The reader is cancelled on overflow so the peer
 * stops sending instead of filling a socket buffer we have abandoned.
 */
export async function readCappedBody(
  body: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new Error(
        `The image is larger than ${formatBytes(limit)}; refusing to read it.`,
      );
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** Sats rendered at the precision the daemon bills at. */
export function formatSats(sats: number | undefined): string {
  if (sats === undefined) return "price unknown";
  return `${sats.toFixed(3)} sats`;
}

/** The `--list` table: one row per image model, recommended first. */
export function formatImageModelList(
  models: ImageModel[],
  curation?: ImageModelCuration,
): string[] {
  const entries = sortImageModelsByRecommendation(models, curation);
  if (entries.length === 0) {
    return ["No image models found in the provider catalogue."];
  }

  const ranked = imageModelRecommendations(curation);
  const rows = entries.map((model) => {
    const sats = satsPerImage(model);
    const resolutions = model.image_pricing?.resolutions ?? [];
    const inputs = model.architecture?.input_modalities ?? ["text"];
    const recommendation = ranked.get(model.id);
    return {
      id: model.id,
      group: recommendation ? recommendation.group ?? "Recommended" : "-",
      modality: inputs.includes("image") ? "text+image->image" : "text->image",
      price: sats === undefined ? "unknown" : sats.toFixed(2),
      resolutions: resolutions.length > 0 ? resolutions.join(", ") : "-",
    };
  });

  const idWidth = Math.max(...rows.map((row) => row.id.length), "MODEL".length);
  const groupWidth = Math.max(...rows.map((row) => row.group.length), "GROUP".length);
  const modalityWidth = Math.max(
    ...rows.map((row) => row.modality.length),
    "MODALITY".length,
  );
  const priceWidth = Math.max(
    ...rows.map((row) => row.price.length),
    "SATS/IMAGE".length,
  );

  return [
    `${entries.length} image model${entries.length === 1 ? "" : "s"} in the provider catalogue:`,
    `  ${"MODEL".padEnd(idWidth)}  ${"GROUP".padEnd(groupWidth)}  ${"MODALITY".padEnd(modalityWidth)}  ${"SATS/IMAGE".padStart(priceWidth)}  RESOLUTIONS`,
    ...rows.map(
      (row) =>
        `  ${row.id.padEnd(idWidth)}  ${row.group.padEnd(groupWidth)}  ${row.modality.padEnd(modalityWidth)}  ${row.price.padStart(priceWidth)}  ${row.resolutions}`,
    ),
  ];
}

/** Most recent usage row for `modelId` at or after `since`. */
export type UsageRow = {
  timestamp: number;
  modelId: string;
  baseUrl?: string;
  satsCost?: number;
  requestId?: string;
};

/**
 * The usage row this request produced, if the daemon has already written it.
 *
 * The CLI cannot read the response's `x-routstr-sdk-request-id` header through
 * the JSON client, so it matches on model plus start time instead. `since` is
 * widened by a second because the row's timestamp comes from the daemon clock
 * while the start time comes from this process.
 */
export function findUsageRow(
  rows: unknown,
  modelId: string,
  since: number,
): UsageRow | undefined {
  if (!Array.isArray(rows)) return undefined;
  const cutoff = since - 1000;
  let best: UsageRow | undefined;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    if (row.modelId !== modelId) continue;
    const timestamp = typeof row.timestamp === "number" ? row.timestamp : NaN;
    if (!Number.isFinite(timestamp) || timestamp < cutoff) continue;
    if (!best || timestamp > best.timestamp) {
      best = {
        timestamp,
        modelId,
        baseUrl: typeof row.baseUrl === "string" ? row.baseUrl : undefined,
        satsCost: typeof row.satsCost === "number" ? row.satsCost : undefined,
        requestId: typeof row.requestId === "string" ? row.requestId : undefined,
      };
    }
  }
  return best;
}
