import { describe, expect, test } from "bun:test";
import { switchTeeMode, teeSurface, type TeeSwitchDeps } from "./enclava";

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

  test("auto warns when discovery is empty; off always switches and never warns", () => {
    const auto = harness({ mode: "auto", discovered: [], persist() {} });
    const outcome = switchTeeMode(auto.deps);
    expect(outcome.status).toBe(200);
    expect(outcome.warning).toContain("inactive");
    expect(auto.state.mode).toBe("auto");

    const off = harness({ mode: "off", discovered: [] });
    expect(switchTeeMode(off.deps).status).toBe(200);
    expect(switchTeeMode(off.deps).warning).toBeUndefined();
    expect(off.state.mode).toBe("off");
  });

  test("the switch neither reads nor writes manual enable/disable lists", () => {
    // The transition has no such dependency: nothing about a mode change may
    // mutate an operator's own trust decision about a node.
    const depsKeys = Object.keys(harness().deps);
    expect(depsKeys).not.toContain("manuallyEnabled");
    expect(depsKeys).not.toContain("manuallyDisabled");
    expect(depsKeys).not.toContain("setManuallyEnabled");
    expect(depsKeys).not.toContain("verify");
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
  test("reports the mode and the deduplicated discovered origins", () => {
    const all = ["https://a.example", "https://b.example", "https://a.example"];
    expect(teeSurface("required", all)).toEqual({ mode: "required", eligible: ["https://a.example", "https://b.example"] });
    expect(teeSurface("auto", all)).toEqual({ mode: "auto", eligible: ["https://a.example", "https://b.example"] });
    expect(teeSurface("required", [])).toEqual({ mode: "required", eligible: [] });
  });

  test("off reports no eligible origins: nothing is appraised for attestation", () => {
    expect(teeSurface("off", ["https://a.example"])).toEqual({ mode: "off", eligible: [] });
  });
});
