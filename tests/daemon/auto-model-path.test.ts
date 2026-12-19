import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  CONFIG_VERSION,
  DEFAULT_CONFIG,
  migrateLegacyConfig,
} from "../../src/utils/config";

// The scenario mutates process.env.ROUTSTRD_DIR before the config module is
// loaded, so it runs in an isolated bun subprocess (same approach as
// auto-refresh.test.ts).

const SCENARIO = join(import.meta.dir, "auto-model-path.scenario.ts");

function runScenario(name: string): { code: number; out: string } {
  const dir = mkdtempSync(join(tmpdir(), `routstrd-auto-model-path-${name}-`));
  const res = spawnSync("bun", [SCENARIO, name], {
    env: {
      ...process.env,
      NODE_ENV: "test",
      ROUTSTRD_DIR: join(dir, "daemon"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = `${res.stdout}${res.stderr}`;
  rmSync(dir, { recursive: true, force: true });
  return { code: res.status ?? res.exitCode ?? -1, out };
}

describe("autoModelPath default and legacy configs", () => {
  test("the shipped default is enabled", () => {
    expect(DEFAULT_CONFIG.autoModelPath).toBe(true);
  });

  test("an unversioned false was the old default, so it migrates to the new one", () => {
    // Off used to be the default, and the daemon rewrote config.json from the
    // merged defaults, so a stored `false` carries no operator intent.
    expect(migrateLegacyConfig({ autoModelPath: false })).toEqual({
      configVersion: CONFIG_VERSION,
    });
  });

  test("an opt-out written to a versioned file survives", () => {
    const optOut = { configVersion: CONFIG_VERSION, autoModelPath: false };
    expect(migrateLegacyConfig(optOut)).toEqual(optOut);
  });
});

describe("auto model path settings endpoint", () => {
  test("persists the toggle and applies it to the next routed request", () => {
    const { code, out } = runScenario("enable-applies-live");
    expect(out).toContain("SCENARIO-OK");
    expect(code).toBe(0);
  });

  test("disabling stops the flag reaching routing, without a restart", () => {
    const { code, out } = runScenario("disable-applies-live");
    expect(out).toContain("SCENARIO-OK");
    expect(code).toBe(0);
  });

  test("a hand-edited config.json is visible but not applied", () => {
    const { code, out } = runScenario("reports-hand-edited-config");
    expect(out).toContain("SCENARIO-OK");
    expect(code).toBe(0);
  });

  test("rejects a non-boolean 'enabled' instead of disabling", () => {
    const { code, out } = runScenario("rejects-invalid-body");
    expect(out).toContain("SCENARIO-OK");
    expect(code).toBe(0);
  });

  test("warms the model-path caches only on an off -> on transition", () => {
    const { code, out } = runScenario("warm-on-enable-transition");
    expect(out).toContain("SCENARIO-OK");
    expect(code).toBe(0);
  });

  test("a failing warm pass does not fail the persisted toggle", () => {
    const { code, out } = runScenario("warm-failure-keeps-toggle-ok");
    expect(out).toContain("SCENARIO-OK");
    expect(code).toBe(0);
  });
});
