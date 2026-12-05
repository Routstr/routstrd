import { describe, expect, test } from "bun:test";
import type { EnclavaMode, EnclavaTrustSpec } from "@routstr/sdk/bun";
import { loadEnclavaTrust, validateEnclavaTrustSpec } from "@routstr/sdk/bun";
import { DEFAULT_CONFIG, ENCLAVA_MODES, validateEnclavaConfig } from "./config";

/**
 * D1 acceptance: trust shape is delegated to the SDK (no local origin /
 * coordinate / hash rules), the mode is checked against the four-value union,
 * the legacy `enabled` / `teeRequired` keys are rejected by name, and the
 * design §7.2 load-time matrix holds exactly.
 */

const VERIFIER = { jsPath: "/v/verifier.js", jsSha256: "a".repeat(64), wasmPath: "/v/verifier.wasm", wasmSha256: "b".repeat(64) };
const PIN = {
  origin: "https://provider.example",
  coordinate: `38421:${"ab".repeat(32)}:3`,
  releasePubkey: "cd".repeat(32),
  imageRepository: "ghcr.io/routstr/core",
};
const TRUST = { verifier: VERIFIER, pins: [PIN] };

describe("validateEnclavaConfig", () => {
  test("no enclava key is off with no trust, and the default config has no enclava entry", () => {
    for (const raw of [undefined, null]) {
      expect(validateEnclavaConfig(raw)).toEqual({ mode: "off" });
    }
    // Startup rewrites config.json from DEFAULT_CONFIG; a fabricated block
    // would make "no trust" indistinguishable from "trust with empty paths".
    expect("enclava" in DEFAULT_CONFIG).toBe(false);
  });

  test("§7.2: off with no trust is valid", () => {
    expect(validateEnclavaConfig({ mode: "off" })).toEqual({ mode: "off" });
  });

  test("§7.2: off with trust keeps it so a later switch needs no restart", () => {
    expect(validateEnclavaConfig({ mode: "off", ...TRUST })).toEqual({ mode: "off", ...TRUST });
  });

  test("§7.2: required with verifier and pins is valid", () => {
    expect(validateEnclavaConfig({ mode: "required", ...TRUST })).toEqual({ mode: "required", ...TRUST });
  });

  test("§7.2: required without trust is invalid, naming what is missing", () => {
    expect(() => validateEnclavaConfig({ mode: "required" })).toThrow(/required needs at least one enclava\.pins/);
    expect(() => validateEnclavaConfig({ mode: "required", pins: [] })).toThrow(/enclava\.pins/);
    expect(() => validateEnclavaConfig({ mode: "required", verifier: VERIFIER, pins: [] })).toThrow(/enclava\.pins/);
  });

  // These two must load with a warning at startup (§7.4 step 1), not fail.
  test.each([["auto", "auto"], ["exclude", "exclude"]] as const)("§7.2: %s is valid with or without trust", (mode) => {
    expect(validateEnclavaConfig({ mode })).toEqual({ mode });
    expect(validateEnclavaConfig({ mode, ...TRUST })).toEqual({ mode, ...TRUST });
  });

  test("pins default to the bundled verifier; an override must be complete and have pins", () => {
    for (const mode of ENCLAVA_MODES) {
      expect(validateEnclavaConfig({ mode, pins: [PIN] })).toEqual({ mode, pins: [PIN] });
    }
    expect(() => validateEnclavaConfig({ mode: "off", pins: [PIN], verifier: { jsPath: VERIFIER.jsPath } })).toThrow(/SHA-256/);
    expect(() => validateEnclavaConfig({ mode: "exclude", verifier: VERIFIER })).toThrow(/enclava\.pins/);
  });

  test("§7.2: legacy enabled and teeRequired are rejected by name, even alongside a valid mode", () => {
    expect(() => validateEnclavaConfig({ enabled: true })).toThrow(/enclava\.enabled.*enclava\.mode/);
    expect(() => validateEnclavaConfig({ enabled: false })).toThrow(/enclava\.enabled/);
    expect(() => validateEnclavaConfig({ teeRequired: true, mode: "required", ...TRUST })).toThrow(/enclava\.teeRequired/);
    expect("enabled" in DEFAULT_CONFIG).toBe(false);
  });

  test("accepts each mode with well-formed trust and returns it unchanged", () => {
    for (const mode of ENCLAVA_MODES) {
      const raw = { mode, ...TRUST };
      expect(validateEnclavaConfig(raw)).toEqual(raw);
      // The same bytes are what the SDK accepts: the daemon added nothing.
      expect(() => validateEnclavaTrustSpec(raw as unknown as EnclavaTrustSpec)).not.toThrow();
    }
  });

  test("rejects a mode outside the union, naming the field", () => {
    for (const mode of ["on", true, 1, "", "TEE", undefined]) {
      expect(() => validateEnclavaConfig({ mode: mode as unknown as EnclavaMode, ...TRUST })).toThrow(/enclava\.mode/);
    }
  });

  test("delegates verifier and pin shape to the SDK and surfaces its message", () => {
    const bad = { ...TRUST, pins: [{ ...PIN, origin: "http://plain.example" }] };
    let sdkMessage = "(sdk accepted)";
    try {
      validateEnclavaTrustSpec(bad as unknown as EnclavaTrustSpec);
    } catch (error) {
      sdkMessage = (error as Error).message;
    }
    expect(sdkMessage).not.toBe("(sdk accepted)");
    expect(() => validateEnclavaConfig({ mode: "required", ...bad })).toThrow(sdkMessage);
  });

  test("a non-object section is refused", () => {
    for (const raw of ["required", 1, [], true]) {
      expect(() => validateEnclavaConfig(raw)).toThrow(/enclava must be an object/);
    }
  });

  test("an identity-only pin loads with no policy or verifier file", async () => {
    // The expected image policy is authenticated inside the signed kind-8428
    // release, so a valid pin carries no path or hash to keep in step.
    const loaded = validateEnclavaConfig({ mode: "off", pins: [PIN] });
    expect(loaded.pins).toEqual([PIN]);
    const [pin] = await loadEnclavaTrust({ pins: loaded.pins! });
    expect(pin).toMatchObject({ origin: PIN.origin, coordinate: PIN.coordinate });
    expect(typeof pin?.appraiser).toBe("function");
    expect(pin).not.toHaveProperty("policyPath");
  });

  test.each(["policyPath", "policySha256"] as const)(
    "rejects the retired pin field %s by name instead of silently changing the trust root",
    (legacy) => {
      // Dropping the field would read as "my approved policy is in use" while
      // the release signer decides instead, so the migration has to be explicit.
      const raw = { mode: "off", pins: [{ ...PIN, [legacy]: "ef".repeat(32) }] };
      expect(() => validateEnclavaConfig(raw)).toThrow(
        new RegExp(`enclava\\.pins\\[0\\]\\.${legacy} is no longer supported.*signed 8428 release`),
      );
      // The whole section is refused, for `required` as well as trustless modes.
      expect(() => validateEnclavaConfig({ ...raw, mode: "required" })).toThrow(legacy);
    },
  );

  test("a retired pin field is refused in any position of the list", () => {
    const other = { ...PIN, origin: "https://second.example" };
    const raw = { mode: "off", pins: [other, { ...PIN, policyPath: "/gone/policy.json" }] };
    expect(() => validateEnclavaConfig(raw)).toThrow(/pins\[1\]\.policyPath/);
  });
});
