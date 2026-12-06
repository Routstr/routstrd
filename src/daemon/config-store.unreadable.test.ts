/**
 * F1: the config store must never write defaults over a file it could not read.
 *
 * `utils/config` resolves CONFIG_FILE from ROUTSTRD_DIR at module import, and
 * `bun test` shares one process across files, so the loaders under test are
 * imported with a query string: a fresh module graph, bound to a temp dir set
 * before the import. The startup-exit case runs `index.ts` as a subprocess,
 * the same way cli.test.ts does, because that is the only honest proof that
 * the daemon refuses to start and leaves the operator's file byte-identical.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(process.env.D2_TMPDIR ?? tmpdir(), "routstrd-config-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Store = typeof import("./config-store");
const configModule = await import("../utils/config");

/**
 * Import config-store bound to a fresh temp dir. `utils/config` resolves
 * CONFIG_FILE from ROUTSTRD_DIR at module import, so the store's import of it
 * is replaced with a copy whose paths point at the temp dir; the query string
 * gives a fresh store module (and therefore a fresh cached-failure slot) per
 * test. mock.module is process-global, hence restored after each test.
 */
async function freshStore(dir = tempDir()): Promise<{ store: Store; dir: string; file: string }> {
  const file = join(dir, "config.json");
  if (readCount) mockReads(readCount);
  mock.module("../utils/config", () => ({
    ...configModule,
    CONFIG_DIR: dir,
    CONFIG_FILE: file,
    REQUESTS_DIR: join(dir, "requests"),
  }));
  const store = await import(`./config-store?d2=${encodeURIComponent(dir)}-${Math.random()}`);
  return { store, dir, file };
}

afterEach(() => {
  mock.restore();
  readCount = undefined;
});

/** Run a loader that must throw ConfigUnreadableError and return the thrown instance. */
function captureUnreadable(store: Store, run: () => unknown): InstanceType<Store["ConfigUnreadableError"]> {
  try {
    run();
  } catch (error) {
    if (error instanceof store.ConfigUnreadableError) return error;
    throw error;
  }
  throw new Error("expected the loader to throw ConfigUnreadableError");
}

/** When set, freshStore mocks "fs" so reads of config.json are counted here. */
let readCount: { n: number } | undefined;
function mockReads(counter: { n: number }): void {
  const fs = require("fs") as typeof import("fs");
  mock.module("fs", () => ({
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]).endsWith("config.json")) counter.n += 1;
      return fs.readFileSync(...args);
    },
  }));
}

describe("loadDaemonConfig (F1)", () => {
  test("(a) missing file yields defaults and creates nothing", async () => {
    const { store, dir } = await freshStore();
    const async = await store.loadDaemonConfig();
    const sync = store.loadDaemonConfigSync();
    expect(async.port).toBe(8008);
    expect(sync.port).toBe(8008);
    expect("enclava" in async).toBe(false);
    expect("enclava" in sync).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    expect(store.cachedConfigError()).toBeUndefined();
  });

  test("(b) corrupt file throws ConfigUnreadableError, leaves the file byte-identical, and no save happens", async () => {
    const { store, file } = await freshStore();
    const corrupt = "{ \"port\": 8008, \"nwc\": ";
    writeFileSync(file, corrupt);
    await expect(store.loadDaemonConfig()).rejects.toBeInstanceOf(store.ConfigUnreadableError);
    expect(() => store.loadDaemonConfigSync()).toThrow(store.ConfigUnreadableError);
    expect(readFileSync(file, "utf-8")).toBe(corrupt);
    const error = store.cachedConfigError();
    expect(error?.path).toBe(file);
    expect(error?.message).toMatch(/Fix or remove the file/);
    // A save is the operator's (or an admin endpoint's) act; nothing in the
    // load path may perform one. The throw above is what prevents the
    // startup write-back, and the file is unchanged to prove it.
    expect(readdirSync(join(file, "..")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("(c) a legacy enclava.enabled key is a load failure, cached like any other", async () => {
    const { store, file } = await freshStore();
    const legacy = JSON.stringify({ port: 9001, enclava: { enabled: true } }, null, 2);
    writeFileSync(file, legacy);
    await expect(store.loadDaemonConfig()).rejects.toThrow(/enclava\.enabled.*enclava\.mode/);
    expect(store.cachedConfigError()).toBeInstanceOf(store.ConfigUnreadableError);
    expect(readFileSync(file, "utf-8")).toBe(legacy);
  });

  test("retired local Enclava policy pins are not silently migrated on disk", async () => {
    const { store, file } = await freshStore();
    const original = JSON.stringify({ enclava: { mode: "required", pins: [{
      origin: "https://provider.example", coordinate: `38421:${"ab".repeat(32)}:3`, releasePubkey: "cd".repeat(32),
      imageRepository: "ghcr.io/routstr/core", policyPath: "/old/policy.json", policySha256: "ef".repeat(32),
    }] } });
    writeFileSync(file, original);
    await expect(store.loadDaemonConfig()).rejects.toThrow(/Remove policyPath and policySha256/);
    expect(readFileSync(file, "utf-8")).toBe(original);
  });

  test("a config with no enclava key stays byte-identical across a startup rewrite of port/host/provider", async () => {
    const { store, file } = await freshStore();
    const original = JSON.stringify({ port: 9001, host: "0.0.0.0", provider: "https://p.example", updateCheck: false }, null, 2);
    writeFileSync(file, original);
    const config = await store.loadDaemonConfig();
    expect("enclava" in config).toBe(false);
    // This is the exact write runDaemon performs at startup. It merges the
    // daemon's defaults into the operator's file (pre-existing behaviour);
    // what must never appear is a fabricated enclava block.
    store.saveDaemonConfig({ ...config, port: config.port, host: config.host, provider: config.provider });
    const rewritten = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    expect("enclava" in rewritten).toBe(false);
    expect(rewritten.port).toBe(9001);
    expect(rewritten.provider).toBe("https://p.example");
  });

  test("(d) two reads after a runtime corrupt edit return the same cached instance; a save clears it", async () => {
    readCount = { n: 0 };
    const counter = readCount;
    const { store, file } = await freshStore();
    writeFileSync(file, JSON.stringify({ port: 8008 }));
    expect((await store.loadDaemonConfig()).port).toBe(8008);
    writeFileSync(file, "{ not json");
    const firstError = captureUnreadable(store, () => store.loadDaemonConfigSync());
    expect(counter.n).toBe(1);
    const secondError = captureUnreadable(store, () => store.loadDaemonConfigSync());
    // One clear error repeated: the file was re-read (recovery must stay
    // possible) but the failure is the same instance, so a background job
    // logs it once.
    expect(secondError).toBe(firstError);
    expect(store.cachedConfigError()).toBe(firstError);
    expect(counter.n).toBe(2);
    // Fixing the file (or an admin save) must make the next read parse again.
    store.saveDaemonConfig({ port: 8008, host: "127.0.0.1", provider: null });
    expect(store.cachedConfigError()).toBeUndefined();
    expect(store.loadDaemonConfigSync().port).toBe(8008);
    expect(readdirSync(join(file, "..")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("an operator who fixes the file recovers without a restart", async () => {
    const { store, file } = await freshStore();
    writeFileSync(file, "{ not json");
    const first = captureUnreadable(store, () => store.loadDaemonConfigSync());
    writeFileSync(file, JSON.stringify({ port: 9002 }));
    expect(store.loadDaemonConfigSync().port).toBe(9002);
    expect(store.cachedConfigError()).toBeUndefined();
    // A second, distinct corruption is a new instance: log-once must not
    // become log-never for a background job that keys on identity.
    writeFileSync(file, "{ also not json");
    const second = captureUnreadable(store, () => store.loadDaemonConfigSync());
    expect(second).not.toBe(first);
    expect(store.cachedConfigError()).toBe(second);
  });
});

describe("startup with an unreadable config (subprocess)", () => {
  test("a wrong verifier override hash refuses startup before config write-back", async () => {
    const dir = tempDir();
    const file = join(dir, "config.json");
    // Both artifacts exist; only the JS digest is wrong, so the failure is the
    // hash check and not a missing file. Pins carry identity only.
    writeFileSync(join(dir, "verifier.js"), "not the verifier");
    writeFileSync(join(dir, "verifier.wasm"), "not wasm either");
    const { createHash } = await import("node:crypto");
    const digest = (name: string) => createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
    const config = JSON.stringify({
      port: 8008,
      enclava: {
        mode: "off",
        verifier: { jsPath: join(dir, "verifier.js"), jsSha256: "0".repeat(64), wasmPath: join(dir, "verifier.wasm"), wasmSha256: digest("verifier.wasm") },
        pins: [{
          origin: "https://provider.example",
          coordinate: `38421:${"ab".repeat(32)}:3`,
          releasePubkey: "cd".repeat(32),
          imageRepository: "ghcr.io/routstr/core",
        }],
      },
    }, null, 2);
    writeFileSync(file, config);
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts")], {
      env: { ...process.env, ROUTSTRD_DIR: dir },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Failed to start Routstr daemon");
    expect(stderr).toContain("SHA-256 mismatch");
    expect(stderr).toContain("verifier.js");
    // The write-back of port/host/provider runs after trust loading; a hash
    // failure must never reach it.
    expect(readFileSync(file, "utf-8")).toBe(config);
  }, 30_000);

  test("(d) the daemon refuses to start on a corrupt file, names the file, and leaves it byte-identical", async () => {
    const dir = tempDir();
    const file = join(dir, "config.json");
    const corrupt = "{ \"port\": ";
    writeFileSync(file, corrupt);
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts")], {
      env: { ...process.env, ROUTSTRD_DIR: dir },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Failed to start Routstr daemon");
    expect(stderr).toContain(file);
    expect(stderr).toContain("Fix or remove the file");
    expect(readFileSync(file, "utf-8")).toBe(corrupt);
  }, 30_000);

  test("a legacy enclava.enabled key refuses startup and leaves config.json byte-identical", async () => {
    const dir = tempDir();
    const file = join(dir, "config.json");
    const legacy = JSON.stringify({ port: 8008, enclava: { enabled: true } }, null, 2);
    writeFileSync(file, legacy);
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts")], {
      env: { ...process.env, ROUTSTRD_DIR: dir },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("enclava.enabled");
    expect(readFileSync(file, "utf-8")).toBe(legacy);
  }, 30_000);
});
