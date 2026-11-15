import { describe, expect, test } from "bun:test";
import { daemonErrorMessage } from "./daemon-client";

/**
 * The daemon answers errors in two shapes, and the CLI must read both.
 *
 * Regression: the ingest 413 copies routstr-core's nested envelope, so a
 * reader that only understands `{ error: "..." }` prints `[object Object]`
 * for it — which is exactly what `routstrd wallet unlock` did with an
 * oversized body before this helper existed.
 */
describe("daemonErrorMessage", () => {
  test("reads the flat shape most routes use", () => {
    expect(daemonErrorMessage({ error: "Missing required 'passphrase' field." }, 400))
      .toBe("Missing required 'passphrase' field.");
  });

  test("reads routstr-core's nested envelope used by the 413 refusal", () => {
    expect(
      daemonErrorMessage(
        { error: { message: "Request body exceeds the 20971520 byte limit", type: "invalid_request", code: 413 } },
        413,
      ),
    ).toBe("Request body exceeds the 20971520 byte limit");
  });

  test("never stringifies an error object", () => {
    // The bug being guarded: a nested object reaching the message directly.
    const message = daemonErrorMessage({ error: { message: "boom" } }, 500);
    expect(message).toBe("boom");
    expect(message).not.toContain("[object");
  });

  test("falls back to the status for unreadable bodies", () => {
    expect(daemonErrorMessage({}, 405)).toBe("HTTP 405");
    // A proxy's HTML page parses to no usable fields.
    expect(daemonErrorMessage({} as any, 502)).toBe("HTTP 502");
    // A bare status-only body must not produce an empty message.
    expect(daemonErrorMessage({ error: { type: "invalid_request" } }, 413)).toBe("HTTP 413");
  });
});
