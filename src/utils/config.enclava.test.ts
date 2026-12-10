import { describe, expect, test } from "bun:test";
import type { EnclavaMode, EnclavaTrustSpec } from "@routstr/sdk/bun";
import { validateEnclavaTrustSpec } from "@routstr/sdk/bun";
import { DEFAULT_CONFIG, ENCLAVA_MODES, validateEnclavaConfig } from "./config";

/**
 * The `enclava` section is a routing policy and nothing else. A node's
 * identity, its image and its release signer all come from signed events, so
 * there is no origin, coordinate, signer or repository to configure — and the
 * fields that used to carry them are refused by name rather than ignored.
 */

const VERIFIER = { jsPath: "/v/verifier.js", jsSha256: "a".repeat(64), wasmPath: "/v/verifier.wasm", wasmSha256: "b".repeat(64) };
const PIN = {
  origin: "https://provider.example",
  coordinate: `38421:${"ab".repeat(32)}:3`,
  releasePubkey: "cd".repeat(32),
  imageRepository: "ghcr.io/routstr/core",
};

describe("validateEnclavaConfig", () => {
  test("no enclava key is off and the default config has no enclava entry", () => {
    for (const raw of [undefined, null]) {
      expect(validateEnclavaConfig(raw)).toEqual({ mode: "off" });
    }
    expect("enclava" in DEFAULT_CONFIG).toBe(false);
  });

  test("every mode is valid on its own, with no pins anywhere", () => {
    for (const mode of ENCLAVA_MODES) {
      expect(validateEnclavaConfig({ mode })).toEqual({ mode });
    }
  });

  test("a verifier override is validated by the SDK and returned", () => {
    expect(validateEnclavaConfig({ mode: "required", verifier: VERIFIER }))
      .toEqual({ mode: "required", verifier: VERIFIER });
    expect(() => validateEnclavaConfig({ mode: "off", verifier: { jsPath: VERIFIER.jsPath } })).toThrow(/SHA-256/);
  });

  test("pins are refused by name, with the reason and the replacement", () => {
    expect(() => validateEnclavaConfig({ mode: "required", pins: [PIN] }))
      .toThrow(/config\.enclava\.pins is not supported.*signed listing supplies its own address/);
    expect(() => validateEnclavaConfig({ mode: "off", pins: [] })).toThrow(/no longer takes pins/);
  });

  test("legacy enabled and teeRequired are refused by name", () => {
    expect(() => validateEnclavaConfig({ enabled: true })).toThrow(/enclava\.enabled.*enclava\.mode/);
    expect(() => validateEnclavaConfig({ teeRequired: true, mode: "required" })).toThrow(/enclava\.teeRequired/);
    expect("enabled" in DEFAULT_CONFIG).toBe(false);
  });

  test("rejects a mode outside the union, naming the field", () => {
    for (const mode of ["on", true, 1, "", "TEE", undefined]) {
      expect(() => validateEnclavaConfig({ mode: mode as unknown as EnclavaMode })).toThrow(/enclava\.mode/);
    }
  });

  test("a non-object section is refused", () => {
    for (const raw of ["required", 1, [], true]) {
      expect(() => validateEnclavaConfig(raw)).toThrow(/enclava must be an object/);
    }
  });

  test("the validated section is exactly what the SDK accepts", () => {
    const validated = validateEnclavaConfig({ mode: "required", verifier: VERIFIER });
    expect(() => validateEnclavaTrustSpec({ ...validated, pins: [] } as unknown as EnclavaTrustSpec)).not.toThrow();
  });
});
