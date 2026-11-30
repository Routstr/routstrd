/**
 * Byte cap on request bodies reaching the HTTP ingress.
 *
 * A routstr-core node reads the proxied body under `max_request_body_bytes`
 * (20 MiB by default, see `_read_bounded_body` in routstr-core) and answers
 * 413 *before* authenticating or charging when the body is larger. Forwarding
 * an oversized body therefore cannot succeed on any node: the SDK prices it,
 * mints provider keys, and every retry is a guaranteed 413. A 22–28 MB prompt
 * produced 43 upstream attempts and ~6.9k sats of reservations in production,
 * so the ingress refuses the body itself, before any lifecycle row, SDK
 * routing, or payment work.
 *
 * The cap counts the bytes this ingress receives, which is not byte-for-byte
 * the body a node measures: after the cap is passed the daemon re-serializes
 * the JSON — it parses the body, may add a default output-token limit, and the
 * SDK stringifies it again — so the forwarded body can be slightly larger than
 * the one that arrived. The cap is therefore a bound on what the ingress will
 * buffer and forward, not a guarantee that a node accepts a body at exactly
 * the cap. Nodes configured below the cap still refuse first (see the SDK's
 * payload-413 handling), and that is why the cap is not the whole fix.
 */

import type { IncomingMessage, ServerResponse } from "http";
import { DEFAULT_MAX_REQUEST_BYTES } from "../../utils/config";

/**
 * The body exceeded the ingress cap; answer 413 without routing it.
 *
 * The message matches routstr-core's `_read_bounded_body` wording exactly —
 * same text, no trailing period — so a caller (and the SDK's
 * `Request body exceeds the <N> byte limit` classifier) recognises a local
 * refusal as the same condition a node would have reported.
 */
export class RequestBodyTooLargeError extends Error {
  /** HTTP status the ingress answers with. */
  readonly status = 413;
  /** The cap that was exceeded, in bytes. */
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    super(`Request body exceeds the ${limitBytes} byte limit`);
    this.name = "RequestBodyTooLargeError";
    this.limitBytes = limitBytes;
  }
}

/** Outcome of reading a configured cap: a usable byte count, or why not. */
export type MaxRequestBytesParse =
  | { ok: true; value: number }
  | { ok: false; reason: string };

/**
 * Read a configured ingress cap, strictly.
 *
 * Shared by both configuration paths (the `ROUTSTRD_MAX_REQUEST_BYTES`
 * environment override and the daemon's `maxRequestBytes` setting) so they
 * cannot disagree. Only a plain decimal byte count is accepted: a
 * `Number.parseInt` read is not strict enough here, because it silently turns
 * `"20MB"` into 20 and `"1e6"` into 1 — caps that reject essentially every
 * request. There is deliberately no minimum beyond "positive": a small cap is
 * a legitimate configuration, not a mistake to override.
 *
 * The caller decides what a rejection means; this function never falls back on
 * its own.
 */
export function parseMaxRequestBytes(raw: unknown): MaxRequestBytesParse {
  if (raw === undefined || raw === null) {
    return { ok: false, reason: "not set" };
  }
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0
      ? { ok: true, value: raw }
      : { ok: false, reason: `${raw} is not a positive integer` };
  }
  if (typeof raw === "string") {
    const text = raw.trim();
    // Decimal digits only: no sign, fraction, exponent, hex, or unit suffix
    // ("20MB", "1e6", "10485760.5", "0x1000" are all rejected, not truncated).
    if (!/^[0-9]+$/.test(text)) {
      return { ok: false, reason: `'${raw}' is not a decimal byte count` };
    }
    const value = Number(text);
    return Number.isSafeInteger(value) && value > 0
      ? { ok: true, value }
      : { ok: false, reason: `'${raw}' is not a positive safe integer` };
  }
  return { ok: false, reason: `unsupported type ${typeof raw}` };
}

/**
 * The ingress body cap: the configured value when it parses, otherwise the
 * routstr-core-matching default. Misconfiguration must never widen the guard
 * (0 or NaN would reject everything, or nothing), so unusable values degrade to
 * the default instead of throwing at startup.
 */
export function resolveMaxRequestBytes(configured: unknown): number {
  const parsed = parseMaxRequestBytes(configured);
  return parsed.ok ? parsed.value : DEFAULT_MAX_REQUEST_BYTES;
}

/**
 * The body size the client declared, or undefined when it declared none (a
 * chunked upload) or declared something unparseable. `Number("")` is 0, so the
 * header is checked for presence explicitly instead of defaulting to zero.
 */
export function declaredBodyBytes(req: IncomingMessage): number | undefined {
  const raw = req.headers["content-length"];
  if (raw === undefined) return undefined;
  const declared = Number(raw);
  return Number.isFinite(declared) && declared >= 0 ? declared : undefined;
}

export function isRequestBodyTooLarge(error: unknown): error is RequestBodyTooLargeError {
  return error instanceof RequestBodyTooLargeError;
}

/**
 * Answer 413 in routstr-core's error *envelope*, not the daemon's usual flat
 * `{ error: "..." }`.
 *
 * The nesting is what makes the refusal legible to everything downstream:
 * routstr-core emits `{"error": {"type", "message", "code"}, "request_id"}`,
 * and `parseCoreError` in `@routstr/sdk` reads only that shape — a
 * string-valued `error` is not treated as the message, so a flat body reaches
 * the SDK as a bare `type` with no message and no code. Nesting the message
 * keeps the wording reachable by the SDK's byte-limit classifier; the trailing
 * period is omitted to match the same regex.
 *
 * `code` stays numeric here because that is core's own spelling for a numeric
 * status. Note that `parseCoreError` drops a numeric `code` from a core
 * envelope as well, so the recoverable fields are `message` and `type`; the
 * tests assert those rather than the code.
 *
 * `connection: close` is required, not cosmetic: the refused upload is
 * deliberately left unread, so this connection cannot carry another request,
 * and Node must close it once the response is flushed rather than wait for a
 * body nobody will consume.
 */
export function sendRequestBodyTooLarge(
  res: ServerResponse,
  error: RequestBodyTooLargeError,
): void {
  res.writeHead(413, { "Content-Type": "application/json", connection: "close" });
  res.end(
    JSON.stringify({
      error: {
        message: error.message,
        type: "invalid_request",
        code: 413,
      },
    }),
  );
}
