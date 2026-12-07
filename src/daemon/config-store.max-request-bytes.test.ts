/**
 * The `ROUTSTRD_MAX_REQUEST_BYTES` override.
 *
 * This exercises `envConfigOverrides` directly instead of going through
 * `loadDaemonConfig`: `utils/config` reads `ROUTSTRD_DIR` at *module* import
 * time, and `bun test` shares one process across files, so a test that sets
 * `ROUTSTRD_DIR` after another file already imported the module would resolve
 * `CONFIG_FILE` to the real `~/.routstrd/config.json`. Reading the override in
 * isolation keeps this test off the filesystem entirely.
 *
 * The parser itself is covered by request-body-limit.test.ts. What matters
 * here is the merge policy: a malformed override must be dropped (leaving any
 * configured `maxRequestBytes` in effect), never coerced into a tiny cap.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { envConfigOverrides } from "./config-store";
import { parseMaxRequestBytes } from "./http/request-body-limit";

const original = process.env.ROUTSTRD_MAX_REQUEST_BYTES;

afterEach(() => {
  if (original === undefined) delete process.env.ROUTSTRD_MAX_REQUEST_BYTES;
  else process.env.ROUTSTRD_MAX_REQUEST_BYTES = original;
});

function overrideFor(value: string | undefined): number | undefined {
  if (value === undefined) delete process.env.ROUTSTRD_MAX_REQUEST_BYTES;
  else process.env.ROUTSTRD_MAX_REQUEST_BYTES = value;
  return envConfigOverrides().maxRequestBytes;
}

describe("ROUTSTRD_MAX_REQUEST_BYTES override", () => {
  it("accepts a plain decimal byte count, including a deliberately small one", () => {
    expect(overrideFor("8192")).toBe(8192);
    expect(overrideFor("1")).toBe(1);
    expect(overrideFor(" 4096 ")).toBe(4096);
  });

  it("drops a malformed override instead of truncating it into a tiny cap", () => {
    // The regression this guards: `Number.parseInt("20MB")` is 20, which would
    // silently install a 20-byte cap and 413 every request. Dropping the
    // override leaves the configured value (or DEFAULT_CONFIG) in effect.
    for (const bad of ["20MB", "20 MiB", "1e6", "10485760.5", "0x1000", "4096abc", "-5", "0"]) {
      expect(overrideFor(bad)).toBeUndefined();
      expect(parseMaxRequestBytes(bad)).toMatchObject({ ok: false });
    }
  });

  it("treats an unset or empty override as no override at all", () => {
    expect(overrideFor(undefined)).toBeUndefined();
    expect(overrideFor("")).toBeUndefined();
  });
});
