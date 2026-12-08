import { describe, expect, test } from "bun:test";
import { daemonErrorMessage, describeApiError } from "../../src/utils/api-error";

describe("describeApiError", () => {
  test("keeps a plain string body as it is", () => {
    expect(describeApiError("Model not found", "HTTP 400")).toBe("Model not found");
  });

  test("unwraps the inference proxy's nested error object", () => {
    // A provider node's envelope, forwarded verbatim by the proxy. `String()` on
    // this produced "[object Object]".
    expect(
      describeApiError(
        {
          type: "all_providers_failed",
          message: "Model 'kling-v4-text-to-image' requires the images API",
          errors: [{ status: 400 }],
        },
        "HTTP 400",
      ),
    ).toBe("Model 'kling-v4-text-to-image' requires the images API");
  });

  test("falls back to the type when there is no message", () => {
    expect(describeApiError({ type: "rate_limited" }, "HTTP 429")).toBe("rate_limited");
  });

  test("serializes an object with neither message nor type", () => {
    expect(describeApiError({ detail: "no balance" }, "HTTP 402")).toBe(
      JSON.stringify({ detail: "no balance" }),
    );
  });

  test("uses the fallback for a missing, empty, or non-object error", () => {
    for (const value of [undefined, null, "", "   ", 42, [], { message: "  " }]) {
      const described = describeApiError(value, "HTTP 500");
      expect(described.trim().length).toBeGreaterThan(0);
    }
    expect(describeApiError(undefined, "HTTP 500")).toBe("HTTP 500");
    expect(describeApiError(42, "HTTP 500")).toBe("HTTP 500");
    expect(describeApiError({}, "HTTP 500")).toBe("{}");
  });
});

// The daemon-body parser shares this module with the images-API one but keeps
// its own precedence: on a daemon route a nested `type` is a snake_case code,
// not prose, so the status reads better there.
describe("daemonErrorMessage", () => {
  test("prefers the flat message", () => {
    expect(daemonErrorMessage({ error: "Missing required 'passphrase' field." }, 400))
      .toBe("Missing required 'passphrase' field.");
  });

  test("unwraps the ingest-side nested envelope's message", () => {
    expect(daemonErrorMessage({ error: { message: "body too large", type: "request_too_large" } }, 413))
      .toBe("body too large");
  });

  test("does not promote a nested type, and falls back to the status", () => {
    expect(daemonErrorMessage({ error: { type: "invalid_request" } }, 413)).toBe("HTTP 413");
    expect(daemonErrorMessage({ error_type: "invalid_request" }, 502)).toBe("HTTP 502");
    expect(daemonErrorMessage({}, 405)).toBe("HTTP 405");
  });
});
