import { describe, expect, test } from "bun:test";
// The SDK's shape (client/confidential/errors.ts): a base class with a stable
// `code`, and subclasses that each overwrite `name`.
class ConfidentialError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ConfidentialError";
  }
}
const sub = (name: string, code: string) =>
  class extends ConfidentialError {
    constructor(message: string) {
      super(code, message);
      this.name = name;
    }
  };
const OfferUnpinnedError = sub("OfferUnpinnedError", "offer_unpinned");
const ProverMissingError = sub("ProverMissingError", "prover_missing");
const ReceiptVerificationError = sub("ReceiptVerificationError", "receipt_verification");
const SessionProtocolError = sub("SessionProtocolError", "session_protocol");
const TrustedHostError = sub("TrustedHostError", "trusted_host_rejected");
import { confidentialErrorStatus } from "./index";

describe("confidentialErrorStatus", () => {
  test("a request the confidential path cannot take is the caller's error", () => {
    expect(confidentialErrorStatus(new ConfidentialError("unsupported_endpoint", "no"))).toEqual({
      status: 400,
      code: "unsupported_endpoint",
    });
    expect(confidentialErrorStatus(new ConfidentialError("offer_no_images", "no"))?.status).toBe(400);
    expect(confidentialErrorStatus(new ConfidentialError("pinned_parameter", "no"))?.status).toBe(400);
    expect(confidentialErrorStatus(new ConfidentialError("no_confidential_provider", "no"))).toEqual({
      status: 400,
      code: "no_confidential_provider",
    });
  });
  test("the SDK's typed subclasses map by code", () => {
    expect(confidentialErrorStatus(new ReceiptVerificationError("bad"))).toEqual({ status: 502, code: "receipt_verification" });
    for (const e of [
      new OfferUnpinnedError("x"),
      new SessionProtocolError("x"),
      new TrustedHostError("x"),
      new ProverMissingError("x"),
    ]) {
      expect(e.name).not.toBe("ConfidentialError");
      expect(confidentialErrorStatus(e)?.status).toBe(502);
    }
  });
  test("a provider connection lost during the answer is a bad gateway", () => {
    expect(confidentialErrorStatus(new ConfidentialError("upstream_lost", "x"))).toEqual({ status: 502, code: "upstream_lost" });
  });
  test("other errors are not mapped", () => {
    expect(confidentialErrorStatus(new Error("boom"))).toBeUndefined();
    expect(confidentialErrorStatus(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBeUndefined();
    expect(confidentialErrorStatus(null)).toBeUndefined();
  });
});

describe("a node refusal keeps the node's status", () => {
  class RequestRefusedError extends ConfidentialError {
    constructor(readonly status: number, reason: string) {
      super("request_refused", `node refused the request: ${reason} (status ${status})`);
      this.name = "RequestRefusedError";
    }
  }
  test("401, 402, 403 and 429 are answered as the node gave them", () => {
    for (const status of [401, 402, 403, 429]) {
      expect(confidentialErrorStatus(new RequestRefusedError(status, "no"))).toEqual({ status, code: "request_refused" });
    }
  });
  test("any other status, or none, stays 502", () => {
    for (const status of [400, 404, 409, 500, 503]) {
      expect(confidentialErrorStatus(new RequestRefusedError(status, "no"))).toEqual({ status: 502, code: "request_refused" });
    }
    expect(confidentialErrorStatus(new ConfidentialError("request_refused", "no"))).toEqual({ status: 502, code: "request_refused" });
    // Only a refusal carries the node's status through.
    expect(confidentialErrorStatus(Object.assign(new ConfidentialError("session_rejected", "no"), { status: 402 }))?.status).toBe(502);
  });
});
