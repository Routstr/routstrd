import { describe, expect, test } from "bun:test";
import type { EnclavaMode } from "@routstr/sdk/bun";
import { DEFAULT_CONFIG, ENCLAVA_MODES, validateEnclavaConfig } from "./config";

/**
 * The `enclava` section is a routing policy and nothing else. A node's
 * identity, its image, its release signer and its verifier all come from signed
 * events and the SDK, so `{ "mode": ... }` is the whole section.
 */

describe("validateEnclavaConfig", () => {
  test("no enclava key is off and the default config has no enclava entry", () => {
    for (const raw of [undefined, null]) {
      expect(validateEnclavaConfig(raw)).toEqual({ mode: "off" });
    }
    expect("enclava" in DEFAULT_CONFIG).toBe(false);
  });

  test("every mode is valid on its own", () => {
    expect(ENCLAVA_MODES).toEqual(["off", "auto", "required"]);
    for (const mode of ENCLAVA_MODES) {
      expect(validateEnclavaConfig({ mode })).toEqual({ mode });
    }
  });

  test("the validated section carries the mode and nothing else", () => {
    // A verifier override is not part of the section: the daemon always uses
    // the verifier bundled with @routstr/sdk.
    expect(validateEnclavaConfig({ mode: "required" })).toEqual({ mode: "required" });
    expect(Object.keys(validateEnclavaConfig({ mode: "required" }))).toEqual(["mode"]);
  });

  test("rejects a mode outside the union, naming the field", () => {
    for (const mode of ["on", "exclude", true, 1, "", "TEE", undefined]) {
      expect(() => validateEnclavaConfig({ mode: mode as unknown as EnclavaMode })).toThrow(/enclava\.mode/);
    }
  });

  test("a non-object section is refused", () => {
    for (const raw of ["required", 1, [], true]) {
      expect(() => validateEnclavaConfig(raw)).toThrow(/enclava must be an object/);
    }
  });
});
