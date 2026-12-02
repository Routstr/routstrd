import { describe, expect, test } from "bun:test";
import { switchTeeMode, teeSurface, type TeeSwitchDeps } from "./enclava";

/**
 * The mode switch is the one place a settings change could leave the daemon
 * inconsistent. These tests drive the pure transition, so every refusal and
 * failure path is checked for the same property: the stored mode and the
 * client agree, and the manual-enable list is what it was.
 */

type EnclavaPinIdentity = { origin: string; coordinate: string };
type SwitchDeps = TeeSwitchDeps<EnclavaPinIdentity>;

const PIN_A: EnclavaPinIdentity = { origin: "https://a.example", coordinate: `38421:${"aa".repeat(32)}:1` };
const PIN_B: EnclavaPinIdentity = { origin: "https://b.example", coordinate: `38421:${"bb".repeat(32)}:2` };

function harness(overrides: Partial<SwitchDeps> = {}) {
  const state = {
    enabled: ["https://manually-enabled.example"] as string[],
    mode: "off" as SwitchDeps["mode"],
    persisted: [] as string[],
  };
  const deps: SwitchDeps = {
    mode: "off",
    force: false,
    pins: [PIN_A],
    hasTransport: true,
    manuallyDisabled: [],
    get manuallyEnabled() {
      return state.enabled;
    },
    setManuallyEnabled: (origins) => {
      state.enabled = origins;
    },
    verify: ({ origin }) => ({ ok: true, origin, imageDigest: "unused" }),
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
  test("required without trust or pins is refused with 409 and no state change", async () => {
    for (const overrides of [{ hasTransport: false }, { pins: [] }] as Partial<SwitchDeps>[]) {
      const { deps, state } = harness({ mode: "required", ...overrides });
      const outcome = await switchTeeMode(deps);
      expect(outcome.status).toBe(409);
      expect(outcome.payload.error_type).toBe("tee_requires_trust");
      expect(state.mode).toBe("off");
      expect(state.enabled).toEqual(["https://manually-enabled.example"]);
    }
  });

  test("auto and exclude without pins switch with a warning; off always switches", async () => {
    for (const [mode, warning] of [["auto", "inactive"], ["exclude", "nothing to exclude"]] as const) {
      const { deps, state } = harness({ mode, pins: [], persist: (m) => state.persisted.push(m) });
      const outcome = await switchTeeMode(deps);
      expect(outcome.status).toBe(200);
      expect(outcome.warning).toContain(warning);
      expect(state.mode).toBe(mode);
    }
    const { deps, state } = harness({ mode: "off", pins: [] });
    expect((await switchTeeMode(deps)).status).toBe(200);
    expect(state.mode).toBe("off");
  });

  test("required enables pinned origins, preserving existing manual enables and never overriding a manual disable", async () => {
    const { deps, state } = harness({
      mode: "required",
      pins: [PIN_A, PIN_B],
      manuallyDisabled: ["https://b.example"],
      persist: (m) => state.persisted.push(m),
    });
    const outcome = await switchTeeMode(deps);
    expect(outcome.status).toBe(200);
    expect(state.mode).toBe("required");
    expect(state.enabled).toContain("https://manually-enabled.example");
    expect(state.enabled).toContain("https://a.example");
    expect(state.enabled).not.toContain("https://b.example");
  });

  test("required with every pinned origin manually disabled is refused and enables nothing", async () => {
    const { deps, state } = harness({ mode: "required", pins: [PIN_A], manuallyDisabled: [PIN_A.origin] });
    const outcome = await switchTeeMode(deps);
    expect(outcome.status).toBe(409);
    expect(outcome.payload.error_type).toBe("tee_no_eligible_origin");
    expect(state.enabled).toEqual(["https://manually-enabled.example"]);
    expect(state.mode).toBe("off");
  });

  test("identity findings are reported per origin and the enable is rolled back; force proceeds", async () => {
    const verify: SwitchDeps["verify"] = ({ origin }) => origin === PIN_A.origin
      ? { ok: false, origin, code: "ENCLAVA_IDENTITY_UNAVAILABLE", reason: "prime Enclava discovery" }
      : { ok: true, origin, imageDigest: "unused" };
    const { deps, state } = harness({ mode: "required", pins: [PIN_A, PIN_B], verify, persist: (m) => state.persisted.push(m) });
    const refused = await switchTeeMode(deps);
    expect(refused.status).toBe(409);
    expect(refused.payload.error_type).toBe("tee_identity_unverified");
    expect(refused.payload.identities).toEqual([
      { origin: PIN_A.origin, code: "ENCLAVA_IDENTITY_UNAVAILABLE", reason: expect.stringContaining("prime Enclava discovery") },
    ]);
    // Atomic: the enable that step 2 performed is undone.
    expect(state.enabled).toEqual(["https://manually-enabled.example"]);
    expect(state.mode).toBe("off");

    const forced = harness({ mode: "required", pins: [PIN_A], verify, force: true, persist: (m) => state.persisted.push(m) });
    expect((await switchTeeMode(forced.deps)).status).toBe(200);
    expect(forced.state.mode).toBe("required");
  });

  test("three identity causes stay distinct, including from the deeper verify pass", async () => {
    const { deps } = harness({
      mode: "required",
      pins: [PIN_A, PIN_B],
      verify: ({ origin }) => origin === PIN_A.origin
        ? { ok: false, origin, code: "ENCLAVA_IDENTITY_MISMATCH", reason: "digest" }
        : { ok: false, origin, code: "ENCLAVA_POLICY_MISMATCH", reason: "policy" },
    });
    const outcome = await switchTeeMode(deps);
    expect(outcome.status).toBe(409);
    expect(outcome.payload.identities).toEqual([
      { origin: PIN_A.origin, code: "ENCLAVA_IDENTITY_MISMATCH", reason: "digest" },
      { origin: PIN_B.origin, code: "ENCLAVA_POLICY_MISMATCH", reason: "policy" },
    ]);
  });

  test("a failed persist reverts the client mode and the enable (atomic on failure)", async () => {
    const { deps, state } = harness({ mode: "required", persist: () => { throw new Error("disk full"); } });
    const outcome = await switchTeeMode(deps);
    expect(outcome.status).toBe(500);
    expect(outcome.payload.error_type).toBe("tee_persist_failed");
    expect(state.mode).toBe("off");
    expect(state.enabled).toEqual(["https://manually-enabled.example"]);
  });
  test("a verifier failure also rolls back manual enables and does not persist", () => {
    const { deps, state } = harness({
      mode: "required", verify: () => { throw new Error("unexpected verifier failure"); },
    });
    expect(switchTeeMode(deps).status).toBe(500);
    expect(state.enabled).toEqual(["https://manually-enabled.example"]);
    expect(state.mode).toBe("off");
    expect(state.persisted).toEqual([]);
  });

});

describe("teeSurface", () => {
  test("mode governs eligibility without renaming or reshaping anything", () => {
    const pinned = ["https://a.example"];
    const all = ["https://a.example", "https://b.example"];
    expect(teeSurface("off", pinned, all)).toEqual({ mode: "off", pinned, eligible: all });
    expect(teeSurface("auto", pinned, all)).toEqual({ mode: "auto", pinned, eligible: all });
    expect(teeSurface("required", pinned, all)).toEqual({ mode: "required", pinned, eligible: ["https://a.example"] });
    expect(teeSurface("exclude", pinned, all)).toEqual({ mode: "exclude", pinned, eligible: ["https://b.example"] });
  });
});
