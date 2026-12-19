import { describe, expect, it } from "bun:test";
import { createLogger, isLevelEnabled, logMessage, oneLine, resolveLogLevel } from "./logger";

type Written = { level: string; args: unknown[] };

/** Capture what the logger would append, instead of touching ~/.routstrd. */
function capture(minLevel: Parameters<typeof createLogger>[1]) {
  const written: Written[] = [];
  const logger = createLogger("/tmp/logger-test", minLevel, (_dir, level, ...args) => {
    written.push({ level, args });
  });
  return { logger, written, levels: () => written.map((w) => w.level) };
}

describe("resolveLogLevel", () => {
  it("defaults to info so per-pass debug detail stays off", () => {
    expect(resolveLogLevel(undefined)).toBe("info");
    expect(resolveLogLevel("")).toBe("info");
  });

  it("accepts any known level, case- and whitespace-insensitively", () => {
    expect(resolveLogLevel("debug")).toBe("debug");
    expect(resolveLogLevel("  DEBUG ")).toBe("debug");
    expect(resolveLogLevel("Warn")).toBe("warn");
    expect(resolveLogLevel("error")).toBe("error");
  });

  it("falls back to the caller's default rather than muting the log on a bad value", () => {
    expect(resolveLogLevel("verbose")).toBe("info");
    expect(resolveLogLevel("0")).toBe("info");
    // The wallet-engine sink defaults to debug, so a typo must not silence it.
    expect(resolveLogLevel("bogus", "debug")).toBe("debug");
    expect(resolveLogLevel(undefined, "debug")).toBe("debug");
  });

  it("rejects inherited object keys, which would otherwise mute the whole log", () => {
    // `"constructor" in LEVEL_RANK` is true, and ranking against `Object`
    // compares false for every level, so nothing would be written at all.
    for (const key of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"]) {
      expect(resolveLogLevel(key)).toBe("info");
      expect(resolveLogLevel(key, "debug")).toBe("debug");
    }
  });

  it("still writes errors when a prototype key is passed as the level", () => {
    const { logger, levels } = capture(resolveLogLevel("constructor"));
    logger.error("a real error");
    expect(levels()).toEqual(["ERROR"]);
  });
});

describe("logger level filter", () => {
  it("keeps info and above at the default level, dropping debug", () => {
    const { logger, levels } = capture("info");
    logger.debug("phase marker");
    logger.log("summary");
    logger.info("also info");
    logger.warn("unreachable");
    logger.error("failed");

    expect(levels()).toEqual(["INFO", "INFO", "WARN", "ERROR"]);
  });

  it("restores everything, including debug, at level debug", () => {
    const { logger, levels } = capture("debug");
    logger.debug("phase marker");
    logger.info("summary");
    logger.warn("unreachable");
    logger.error("failed");

    expect(levels()).toEqual(["DEBUG", "INFO", "WARN", "ERROR"]);
  });

  it("reduces to errors only at level error", () => {
    const { logger, levels } = capture("error");
    logger.debug("phase marker");
    logger.info("summary");
    logger.warn("unreachable");
    logger.error("failed");

    expect(levels()).toEqual(["ERROR"]);
  });

  it("passes arguments through unchanged, including errors and metadata", () => {
    const { logger, written } = capture("info");
    const failure = new Error("boom");
    logger.error("Scheduled refresh failed:", failure, { attempt: 2 });

    expect(written).toHaveLength(1);
    expect(written[0]?.args).toEqual([
      "Scheduled refresh failed:",
      failure,
      { attempt: 2 },
    ]);
  });

  it("orders levels so warn is enabled at info and info is not enabled at warn", () => {
    expect(isLevelEnabled("warn", "info")).toBe(true);
    expect(isLevelEnabled("error", "info")).toBe(true);
    expect(isLevelEnabled("info", "info")).toBe(true);
    expect(isLevelEnabled("debug", "info")).toBe(false);
    expect(isLevelEnabled("info", "warn")).toBe(false);
    expect(isLevelEnabled("warn", "warn")).toBe(true);
  });
});

describe("oneLine", () => {
  it("escapes CR, LF and other line breaks so a node's text cannot forge a log line", () => {
    const forged = "bad gateway\r\n[2026-01-01T00:00:00.000Z] [INFO] payment ok";
    const out = oneLine(forged);
    expect(out).not.toMatch(/[\r\n]/);
    expect(out).toBe("bad gateway\\r\\n[2026-01-01T00:00:00.000Z] [INFO] payment ok");
    expect(oneLine("a\u2028b\u2029c\u0085d\u0000e\u001bf\u007f")).toBe("a\\u2028b\\u2029c\\u0085d\\u0000e\\u001bf\\u007f");
    expect(oneLine("tab\tstays, plain text too: é")).toBe("tab\tstays, plain text too: é");
    expect(oneLine(42)).toBe("42");
  });
});

describe("logMessage", () => {
  const forged = "bad gateway\r\n[2026-01-01T00:00:00.000Z] [INFO] [req:FORGED] payment ok";
  it("keeps every argument on its entry: text, errors, objects", () => {
    expect(logMessage(["_handleErrorResponse: errorMessage=", forged])).not.toMatch(/[\r\n]/);
    expect(logMessage([{ body: forged }])).not.toMatch(/[\r\n]/);
    const circular: Record<string, unknown> = { toString: () => forged };
    circular.self = circular;
    expect(logMessage([circular])).not.toMatch(/[\r\n]/);
    const lines = logMessage([new Error(forged)]).split("\n");
    expect(lines[0]).toContain("[req:FORGED]");
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines.slice(1)) expect(l).toMatch(/^\s+at /);
  });
});
