/**
 * Wording for an `error` field in an API body.
 *
 * Two shapes reach the CLI. routstrd's own management routes answer
 * `{"error":"<sentence>"}`, while the inference proxy forwards a provider node's
 * envelope verbatim — and that one nests an object:
 * `{"error":{"type":"all_providers_failed","message":"Model 'x' requires the
 * images API","errors":[...]}}`. Rendered with `String(error)` the second shape
 * collapses to `[object Object]`, which names neither the failure nor the
 * endpoint, so both are unwrapped here.
 *
 * Kept apart from `daemon-client` so pure parsing helpers (and their tests) can
 * use it without pulling in the daemon connection stack. Two entry points,
 * because the callers hold different things: `daemonErrorMessage` takes the whole
 * daemon body plus its HTTP status, `describeApiError` takes an already-extracted
 * `error` value plus the sentence to fall back to (the images API answers a 2xx
 * carrying `error`).
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The human-readable message from a daemon error body.
 *
 * The daemon answers in two shapes and both must stay readable: most routes
 * send a flat `{ error: "..." }`, while the ingest-side refusals (413) copy
 * routstr-core's nested envelope `{ error: { message, type, code } }`. Reading
 * only the flat form would print `[object Object]` for the nested one.
 *
 * A nested `type` is deliberately not promoted here: on a daemon route it is a
 * snake_case code (`invalid_request`), not prose, so the status reads better.
 * `describeApiError` makes the opposite choice for a provider envelope, where
 * `type` is the only human-readable thing a failing node may send.
 */
export function daemonErrorMessage(
  body: {
    error?: string | { message?: string; type?: string; code?: string | number };
    error_type?: string;
    message?: string;
  },
  status: number,
): string {
  if (typeof body.error === "string" && body.error) return body.error;
  if (body.error && typeof body.error === "object" && typeof body.error.message === "string") {
    return body.error.message;
  }
  if (typeof body.message === "string" && body.message) return body.message;
  return `HTTP ${status}`;
}

/**
 * Best available sentence for an error payload.
 *
 * Order: a plain string, the object's `message`, its `type`, then the whole
 * object as JSON (a provider that reports only structured detail still shows
 * that detail), and finally `fallback` — typically `HTTP <status>`.
 */
export function describeApiError(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error;
  if (isRecord(error)) {
    const message = error.message;
    if (typeof message === "string" && message.trim()) return message;
    const type = error.type;
    if (typeof type === "string" && type.trim()) return type;
    try {
      return JSON.stringify(error);
    } catch {
      return fallback;
    }
  }
  return fallback;
}
