import { describe, expect, test } from "bun:test";
import { normalizeEnclavaTrust, sameEnclavaTrust, switchTeeMode, teeSurface, type TeeSwitchDeps } from "./enclava";

/**
 * The mode switch is the one place a settings change could leave the daemon
 * inconsistent. These tests drive the pure transition, so every refusal and
 * failure path is checked for the same property: the stored mode and the
 * client agree.
 *
 * There are no pins to consult any more. `required` means "appraise", and the
 * appraised origin set is discovery's, not config's.
 */

type SwitchDeps = TeeSwitchDeps;

function harness(overrides: Partial<SwitchDeps> = {}) {
  const state = { mode: "off" as SwitchDeps["mode"], persisted: [] as string[] };
  const deps: SwitchDeps = {
    mode: "off",
    force: false,
    hasTransport: true,
    discovered: ["https://a.example"],
    currentMode: () => state.mode,
    setMode: (mode) => {
      state.mode = mode;
    },
    persist: (mode) => {
      if (mode === "required") throw new Error("disk full");
      state.persisted.push(mode);
    },
    ...overrides,
  };
  return { deps, state };
}

describe("switchTeeMode", () => {
  test("required without a transport is refused with 409 and no state change", () => {
    const { deps, state } = harness({ mode: "required", hasTransport: false });
    const outcome = switchTeeMode(deps);
    expect(outcome.status).toBe(409);
    expect(outcome.payload.error_type).toBe("tee_requires_trust");
    expect(state.mode).toBe("off");
  });

  test("required does not need pins: any discovered origin is a candidate", () => {
    const { deps, state } = harness({ mode: "required", discovered: ["https://a.example"], persist: (m) => state.persisted.push(m) });
    const outcome = switchTeeMode(deps);
    expect(outcome.status).toBe(200);
    expect(state.mode).toBe("required");
    expect(state.persisted).toEqual(["required"]);
  });

  test("required warns, but still switches, when nothing is discovered yet", () => {
    const { deps } = harness({ mode: "required", discovered: [], persist: () => {} });
    const outcome = switchTeeMode(deps);
    expect(outcome.status).toBe(200);
    expect(outcome.warning).toContain("no origins discovered");
  });

  test("auto and exclude warn when discovery is empty; off always switches", () => {
    for (const [mode, warning] of [["auto", "inactive"], ["exclude", "nothing to exclude"]] as const) {
      const { deps, state } = harness({ mode, discovered: [], persist: (m) => state.persisted.push(m) });
      const outcome = switchTeeMode(deps);
      expect(outcome.status).toBe(200);
      expect(outcome.warning).toContain(warning);
      expect(state.mode).toBe(mode);
    }
    const { deps, state } = harness({ mode: "off", discovered: [] });
    expect(switchTeeMode(deps).status).toBe(200);
    expect(state.mode).toBe("off");
  });

  test("a failed persist reverts the client mode (atomic on failure)", () => {
    const { deps, state } = harness({ mode: "required", persist: () => { throw new Error("disk full"); } });
    const outcome = switchTeeMode(deps);
    expect(outcome.status).toBe(500);
    expect(outcome.payload.error_type).toBe("tee_persist_failed");
    expect(state.mode).toBe("off");
  });
});

describe("teeSurface", () => {
  test("reports the mode and the discovered origins, without inventing a pinned subset", () => {
    const all = ["https://a.example", "https://b.example", "https://a.example"];
    expect(teeSurface("off", all)).toEqual({ mode: "off", eligible: ["https://a.example", "https://b.example"] });
    expect(teeSurface("required", all)).toEqual({ mode: "required", eligible: ["https://a.example", "https://b.example"] });
    expect(teeSurface("required", [])).toEqual({ mode: "required", eligible: [] });
  });
});

describe("trust drift between config.json and the running daemon", () => {
  const verifier = { jsPath: "/v/verifier.js", jsSha256: "A".repeat(64), wasmPath: "/v/verifier.wasm", wasmSha256: "B".repeat(64) };

  test("equivalent verifiers compare equal, ignoring hash case and path order", () => {
    expect(sameEnclavaTrust({}, {})).toBe(true);
    expect(sameEnclavaTrust(undefined, {})).toBe(true);
    expect(sameEnclavaTrust({ verifier }, { verifier: { ...verifier, jsSha256: verifier.jsSha256.toLowerCase(), wasmSha256: verifier.wasmSha256.toLowerCase() } })).toBe(true);
  });

  test("adding, removing or changing the verifier override is a mismatch", () => {
    expect(sameEnclavaTrust({}, { verifier })).toBe(false);
    expect(sameEnclavaTrust({ verifier }, {})).toBe(false);
    expect(sameEnclavaTrust({ verifier }, { verifier: { ...verifier, jsPath: "/v/other.js" } })).toBe(false);
    expect(sameEnclavaTrust({ verifier }, { verifier: { ...verifier, wasmSha256: "C".repeat(64) } })).toBe(false);
  });

  test("the normalised form carries no origin list", () => {
    expect(normalizeEnclavaTrust({ verifier })).toBe(JSON.stringify({ verifier: {
      jsPath: verifier.jsPath, jsSha256: verifier.jsSha256.toLowerCase(),
      wasmPath: verifier.wasmPath, wasmSha256: verifier.wasmSha256.toLowerCase(),
    } }));
  });
});
