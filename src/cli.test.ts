import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createServer } from "node:net";
import { generateSecretKey, nip19 } from "nostr-tools";
import { npubFromSecretKey } from "./utils/nip98";
import {
  collectRecentRequestsFromLines,
  formatAutoModelPathStatus,
  findAlternativeMints,
  getLivePidFileOwner,
  initializeWallet,
  isInsufficientSendError,
  parseAutoModelPathArg,
  parseBolt11AmountSats,
  parseMonthlyLimitSats,
  parseStructuredLogLine,
} from "./cli";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "routstrd-wallet-test-"));
  tempDirs.push(dir);
  return dir;
}

function permissions(path: string): number {
  return statSync(path).mode & 0o777;
}

type ProxyRequest = { method: string; path: string; search: string; body?: unknown; headers: Headers };

/** A 64-char hex pubkey; the CLI normalizes it to an npub1... value. */
const TEST_NPUB = "ab".repeat(32);

/**
 * Run a `routstrd` subcommand against a fake auth proxy. `/health` answers
 * unconditionally because the CLI probes it before every management command;
 * every other request is recorded and answered by `respond`.
 */
async function runAgainstProxy(
  args: string[],
  respond: (request: ProxyRequest) => Response,
  options: { config?: object; env?: Record<string, string> } = {},
) {
  const requests: ProxyRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      const path = url.pathname;
      if (path === "/health") return Response.json({ status: "ok" });
      const raw = await req.text();
      const request = {
        method: req.method,
        path,
        search: url.search,
        body: raw ? JSON.parse(raw) : undefined,
        headers: req.headers,
      };
      requests.push(request);
      return respond(request);
    },
  });
  const dir = makeTempDir();
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ daemonUrl: server.url.origin, updateCheck: false, ...options.config }),
  );
  try {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), ...args], {
      env: { ...process.env, ROUTSTRD_AUTH_BOOTSTRAP_TOKEN: undefined, ...options.env, ROUTSTRD_DIR: dir },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, requests };
  } finally {
    server.stop(true);
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("getLivePidFileOwner", () => {
  test("returns a live owner from a valid PID file", () => {
    expect(
      getLivePidFileOwner("/wallet/wallet.pid", {
        readFile: () => "4242\n",
        isProcessRunning: (pid) => pid === 4242,
      }),
    ).toBe(4242);
  });

  test("rejects missing, malformed, dead, and non-positive owners", () => {
    const running = () => true;
    expect(
      getLivePidFileOwner("/missing", {
        readFile: () => {
          throw new Error("ENOENT");
        },
        isProcessRunning: running,
      }),
    ).toBeNull();
    expect(
      getLivePidFileOwner("/malformed", {
        readFile: () => "not-a-pid",
        isProcessRunning: running,
      }),
    ).toBeNull();
    expect(
      getLivePidFileOwner("/zero", {
        readFile: () => "0",
        isProcessRunning: running,
      }),
    ).toBeNull();
    expect(
      getLivePidFileOwner("/dead", {
        readFile: () => "4242",
        isProcessRunning: () => false,
      }),
    ).toBeNull();
  });
});

describe("parseStructuredLogLine", () => {
  test("extracts timestamp, level, request id, model, and routing flag", () => {
    const line =
      "[2026-08-27T13:00:00.000Z] [INFO] [req:a1b2c3d4] [model:gpt-5] Routing request with path: /v1/chat/completions";

    expect(parseStructuredLogLine(line)).toEqual({
      timestamp: "2026-08-27T13:00:00.000Z",
      level: "INFO",
      requestId: "a1b2c3d4",
      modelId: "gpt-5",
      isRouting: true,
    });
  });

  test("parses SDK child lines without marking them as routing lines", () => {
    const line =
      "[2026-08-27T13:00:01.000Z] [DEBUG] [req:a1b2c3d4] [model:gpt-5] [BalanceManager] token stuff";

    expect(parseStructuredLogLine(line)).toEqual({
      timestamp: "2026-08-27T13:00:01.000Z",
      level: "DEBUG",
      requestId: "a1b2c3d4",
      modelId: "gpt-5",
      isRouting: false,
    });
  });

  test("handles legacy lines that have a request id but no model tag", () => {
    const line =
      "[2026-08-27T13:00:02.000Z] [INFO] [req:deadbeef] Routing request with path: /v1/responses";

    expect(parseStructuredLogLine(line)).toEqual({
      timestamp: "2026-08-27T13:00:02.000Z",
      level: "INFO",
      requestId: "deadbeef",
      modelId: undefined,
      isRouting: true,
    });
  });

  test("extracts the bare request id from colon-joined legacy child tags", () => {
    const line =
      "[2026-08-27T13:00:04.000Z] [INFO] [req:deadbeef:RoutstrClient] [RoutstrClient] generic request pricing input {\"modelId\":\"deepseek-v4-flash-0731\"}";

    const parsed = parseStructuredLogLine(line);
    expect(parsed.requestId).toBe("deadbeef");
    expect(parsed.modelId).toBe("deepseek-v4-flash-0731");
    expect(parsed.isRouting).toBe(false);
  });

  test("falls back to the JSON modelId when no model tag is present", () => {
    const line =
      "[2026-08-27T13:00:05.000Z] [INFO] [req:deadbeef:RoutstrClient] [RoutstrClient] generic request pricing input {\"modelId\":\"deepseek-v4-pro-0813\",\"messageCount\":121}";

    expect(parseStructuredLogLine(line).modelId).toBe("deepseek-v4-pro-0813");
  });

  test("returns an empty record for plain non-request lines", () => {
    const line = "[2026-08-27T13:00:03.000Z] [WARN] Some startup message";

    expect(parseStructuredLogLine(line)).toEqual({
      timestamp: "2026-08-27T13:00:03.000Z",
      level: "WARN",
      requestId: undefined,
      modelId: undefined,
      isRouting: false,
    });
  });
});

describe("parseAutoModelPathArg", () => {
  test("reports the current setting when no state is given", () => {
    expect(parseAutoModelPathArg(undefined)).toEqual({ kind: "status" });
    expect(parseAutoModelPathArg("status")).toEqual({ kind: "status" });
    expect(parseAutoModelPathArg(" ")).toEqual({ kind: "status" });
  });

  test("accepts case-insensitive on/off spellings", () => {
    for (const raw of ["on", "ENABLE", " Enabled ", "true"]) {
      expect(parseAutoModelPathArg(raw)).toEqual({ kind: "set", enabled: true });
    }
    for (const raw of ["off", "Disable", "disabled", "false"]) {
      expect(parseAutoModelPathArg(raw)).toEqual({ kind: "set", enabled: false });
    }
  });

  test("recognises toggle separately from an explicit value", () => {
    expect(parseAutoModelPathArg("toggle")).toEqual({ kind: "toggle" });
  });

  test("rejects anything else instead of guessing", () => {
    // "yes"/"no"/"1" must not silently map onto on/off.
    expect(parseAutoModelPathArg("yes")).toEqual({
      kind: "invalid",
      value: "yes",
    });
    expect(parseAutoModelPathArg("1")).toEqual({ kind: "invalid", value: "1" });
  });
});

describe("formatAutoModelPathStatus", () => {
  test("reports the live value of a running daemon", () => {
    expect(
      formatAutoModelPathStatus({
        autoModelPath: true,
        configured: true,
        running: true,
      }),
    ).toEqual(["Automatic model-path selection: enabled"]);
  });

  test("warns when a hand-edited config.json disagrees with the daemon", () => {
    const lines = formatAutoModelPathStatus({
      autoModelPath: false,
      configured: true,
      running: true,
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("Automatic model-path selection: disabled");
    expect(lines[1]).toContain("config.json says enabled");
    expect(lines[1]).toContain("routstrd restart");
  });

  test("does not present a stopped daemon's file value as the live value", () => {
    expect(
      formatAutoModelPathStatus({
        autoModelPath: true,
        configured: true,
        running: false,
      }),
    ).toEqual([
      "Automatic model-path selection: enabled (configured; the daemon is not running)",
    ]);
  });
});

describe("collectRecentRequestsFromLines", () => {
  const lines = [
    "[2026-08-27T13:00:00.000Z] [INFO] [req:11111111] [model:gpt-5] Routing request with path: /a",
    "[2026-08-27T13:00:01.000Z] [DEBUG] [req:11111111] [model:gpt-5] [BalanceManager] token",
    "[2026-08-27T13:00:02.000Z] [INFO] [req:22222222] [model:claude-sonnet-4.5] Routing request with path: /b",
    "[2026-08-27T13:00:03.000Z] [DEBUG] [req:22222222] [model:claude-sonnet-4.5] [ModelManager] refresh",
  ];

  test("returns one record per request, newest first", () => {
    expect(collectRecentRequestsFromLines(lines, 10)).toEqual([
      {
        requestId: "22222222",
        modelId: "claude-sonnet-4.5",
        timestamp: "2026-08-27T13:00:02.000Z",
      },
      {
        requestId: "11111111",
        modelId: "gpt-5",
        timestamp: "2026-08-27T13:00:00.000Z",
      },
    ]);
  });

  test("respects the limit", () => {
    expect(collectRecentRequestsFromLines(lines, 1)).toEqual([
      {
        requestId: "22222222",
        modelId: "claude-sonnet-4.5",
        timestamp: "2026-08-27T13:00:02.000Z",
      },
    ]);
  });

  test("defaults the model to unknown for legacy routing lines", () => {
    const legacy = [
      "[2026-08-27T13:00:00.000Z] [INFO] [req:deadbeef] Routing request with path: /a",
    ];

    expect(collectRecentRequestsFromLines(legacy, 10)).toEqual([
      {
        requestId: "deadbeef",
        modelId: "unknown",
        timestamp: "2026-08-27T13:00:00.000Z",
      },
    ]);
  });

  test("enriches the model from a sibling pricing line in legacy logs", () => {
    const legacy = [
      "[2026-08-27T13:00:00.000Z] [INFO] [req:deadbeef] Routing request with path: /a",
      "[2026-08-27T13:00:01.000Z] [INFO] [req:deadbeef:RoutstrClient] [RoutstrClient] generic request pricing input {\"modelId\":\"deepseek-v4-flash-0731\"}",
    ];

    expect(collectRecentRequestsFromLines(legacy, 10)).toEqual([
      {
        requestId: "deadbeef",
        modelId: "deepseek-v4-flash-0731",
        timestamp: "2026-08-27T13:00:00.000Z",
      },
    ]);
  });
});

describe("initializeWallet", () => {
  test("creates the wallet directory and config with restrictive permissions", () => {
    const walletDir = join(makeTempDir(), "wallet");

    initializeWallet(walletDir);

    const walletConfig = join(walletDir, "config.json");
    expect(permissions(walletDir)).toBe(0o700);
    expect(permissions(walletConfig)).toBe(0o600);

    const config = JSON.parse(readFileSync(walletConfig, "utf8"));
    expect(config.encrypted).toBe(false);
    expect(typeof config.mnemonic).toBe("string");
    expect(config.mnemonic.length).toBeGreaterThan(0);
  });

  test("repairs permissions without replacing an existing wallet", () => {
    const walletDir = join(makeTempDir(), "wallet");
    const walletConfig = join(walletDir, "config.json");
    const existingConfig = JSON.stringify({ mnemonic: "existing seed" });

    mkdirSync(walletDir, { mode: 0o755 });
    writeFileSync(walletConfig, existingConfig, { mode: 0o644 });

    initializeWallet(walletDir);

    expect(readFileSync(walletConfig, "utf8")).toBe(existingConfig);
    expect(permissions(walletDir)).toBe(0o700);
    expect(permissions(walletConfig)).toBe(0o600);
  });
});

describe("offline settlement confirmation", () => {
  test("refuses non-interactive mark-spent without --yes before contacting the daemon", async () => {
    const proc = Bun.spawn([
      process.execPath, join(import.meta.dir, "index.ts"), "wallet", "send", "mark-spent", "test-operation",
    ], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited).toBe(1);
    expect(stderr).toContain("use --yes for non-interactive use");
  });
});


describe("offline sweep CLI", () => {
  const summary = { dryRun: false, minAgeMs: 604800000, candidates: 0, skipped: 0,
    stuck: 0, claimed: 0, reclaimed: 0, unresolved: 0, failed: 0, operations: [] };

  async function run(args: string[], output: Record<string, unknown> = summary) {
    const bodies: unknown[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (req) => {
      if (new URL(req.url).pathname === "/health") return Response.json({ status: "ok" });
      bodies.push(await req.json());
      return Response.json({ output });
    } });
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ daemonUrl: server.url.origin, updateCheck: false }));
    try {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), "wallet", "sweep-offline", ...args], {
        env: { ...process.env, ROUTSTRD_DIR: dir }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
      ]);
      return { stdout, stderr, exitCode, bodies };
    } finally { server.stop(true); }
  }

  test("refuses invalid ages and mint filters before contacting the daemon", async () => {
    for (const minAge of ["", "-1", "NaN", "Infinity", "1hour", "9999999999999999999"]) {
      const result = await run(["--min-age", minAge, "--yes"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Invalid --min-age");
      expect(result.bodies).toEqual([]);
    }
    for (const mint of ["", " ", "bad-url"]) {
      const result = await run(["--mint-url", mint, "--yes"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("mintUrl");
      expect(result.bodies).toEqual([]);
    }
  });

  test("requires consent without a TTY", async () => {
    const result = await run([]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("requires confirmation");
    expect(result.bodies).toEqual([]);
  });

  test("parses fractional hours and normalizes filters for a local preview", async () => {
    const result = await run(["--dry-run", "--min-age", "0.25", "--mint-url", "HTTPS://MINT.EXAMPLE:443/"]);
    expect(result.exitCode).toBe(0);
    expect(result.bodies).toEqual([{ dryRun: true, confirmed: false, minAgeMs: 900000, mintUrl: "https://mint.example" }]);
    expect(result.stdout).toContain("not checked with mint");
    expect(result.stderr).toContain("No aged pending offline sends matched mint");
  });

  test("accepts explicit confirmation and defaults to seven days", async () => {
    const result = await run(["--yes"]);
    expect(result.exitCode).toBe(0);
    expect(result.bodies).toEqual([{ dryRun: false, confirmed: true, minAgeMs: 604800000 }]);
  });

  test("returns nonzero for failed, unresolved and stuck sends (including previews)", async () => {
    for (const kind of ["failed", "unresolved", "stuck"]) {
      const result = await run(["--yes"], { ...summary, [kind]: 1 });
      expect(result.exitCode).toBe(1);
    }
    const preview = await run(["--dry-run"], { ...summary, stuck: 1,
      operations: [{ operationId: "stuck-op", mintUrl: "https://mint.example", amount: 8, outcome: "stuck", error: "manual recovery via seed restore may be needed" }] });
    expect(preview.exitCode).toBe(1);
    expect(preview.stdout).toContain("stuck-op");
    expect(preview.stdout).toContain("seed restore");
  });

  test("rejects the removed cleanup --include-offline escape hatch", async () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), "wallet", "cleanup", "--include-offline", "--yes"], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    expect(await new Response(proc.stderr).text()).toContain("unknown option '--include-offline'");
    expect(await proc.exited).toBe(1);
  });
});

describe("send mint fallback", () => {
  const INVOICE_2000_SATS =
    "lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567";
  const AMOUNTLESS_INVOICE = `lnbc1${"q".repeat(111)}lvhfca`;
  const DEFAULT_MINT = "https://mint.minibits.cash/Bitcoin";
  const ALT_MINT = "https://21mint.me";
  const OTHER_MINT = "https://mint.cubabitcoin.org";

  function sendResponder(
    balances: Record<string, number>,
    sendResponse: (request: ProxyRequest) => Response,
  ) {
    return (request: ProxyRequest): Response => {
      if (request.path === "/wallet/status") {
        return Response.json({ output: { state: "UNLOCKED" } });
      }
      if (request.path === "/wallet/balance") {
        return Response.json({
          output: { balances, unit: "sat", activeMint: DEFAULT_MINT },
        });
      }
      if (request.path === "/wallet/send/bolt11" || request.path === "/wallet/send/cashu") {
        return sendResponse(request);
      }
      return Response.json({ error: "Unknown endpoint." }, { status: 404 });
    };
  }

  test("explains the alternative mints instead of prompting without a TTY", async () => {
    const result = await runAgainstProxy(
      ["send", INVOICE_2000_SATS],
      sendResponder(
        { [DEFAULT_MINT]: 276, [ALT_MINT]: 8919, [OTHER_MINT]: 6828 },
        () => Response.json({ error: "Not enough proofs to send" }, { status: 500 }),
      ),
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`Default mint could not cover the send`);
    expect(result.stderr).toContain("before fees");
    expect(result.stderr).toContain(ALT_MINT);
    expect(result.stderr).toContain("8919 sats");
    expect(result.stderr).toContain("--any-mint");
    expect(result.requests.filter((r) => r.path === "/wallet/send/bolt11")).toHaveLength(1);
  });

  test("--any-mint pays a bolt11 invoice from the best funded alternative", async () => {
    const result = await runAgainstProxy(
      ["send", INVOICE_2000_SATS, "--any-mint"],
      sendResponder(
        { [DEFAULT_MINT]: 276, [ALT_MINT]: 8919, [OTHER_MINT]: 6828 },
        (request) => {
          if (!(request.body as { mintUrl?: string } | undefined)?.mintUrl) {
            return Response.json({ error: "Not enough proofs to send" }, { status: 500 });
          }
          return Response.json({ output: { message: "Payment sent successfully" } });
        },
      ),
    );

    expect(result.exitCode).toBe(0);
    const sends = result.requests.filter((r) => r.path === "/wallet/send/bolt11");
    expect(sends.map((r) => (r.body as { mintUrl?: string }).mintUrl)).toEqual([
      undefined,
      ALT_MINT,
    ]);
    expect(result.stderr).toContain(`Using ${ALT_MINT} (8919 sats)`);
    expect(result.stdout).toContain("Payment sent successfully");
  });

  test("--any-mint sends Cashu from an alternative mint", async () => {
    const result = await runAgainstProxy(
      ["wallet", "send", "cashu", "500", "--any-mint"],
      sendResponder({ [DEFAULT_MINT]: 100, [ALT_MINT]: 1000 }, (request) => {
        if (!(request.body as { mintUrl?: string } | undefined)?.mintUrl) {
          return Response.json({ error: "Not enough funds available to send" }, { status: 500 });
        }
        return Response.json({ output: { token: "cashu-token", amount: 500 } });
      }),
    );

    expect(result.exitCode).toBe(0);
    const sends = result.requests.filter((r) => r.path === "/wallet/send/cashu");
    expect(sends.at(-1)?.body).toEqual({
      amount: 500,
      offline: false,
      mintUrl: ALT_MINT,
    });
  });

  test("keeps using the default mint when it covers the amount", async () => {
    const result = await runAgainstProxy(
      ["wallet", "send", "cashu", "500"],
      sendResponder({ [DEFAULT_MINT]: 1000, [ALT_MINT]: 5000 }, () =>
        Response.json({ output: { token: "cashu-token", amount: 500 } }),
      ),
    );

    expect(result.exitCode).toBe(0);
    const sends = result.requests.filter((r) => r.path === "/wallet/send/cashu");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.body).toEqual({ amount: 500, offline: false });
    expect(result.requests.some((r) => r.path === "/wallet/balance")).toBe(false);
  });

  test("falls back to the next mint with enough balance after a swap refusal", async () => {
    const result = await runAgainstProxy(["send", "500", "--any-mint"], (request) => {
      if (request.path === "/wallet/status") {
        return Response.json({ output: { state: "UNLOCKED" } });
      }
      if (request.path === "/wallet/balance") {
        return Response.json({
          output: { balances: { [ALT_MINT]: 800, [OTHER_MINT]: 500 } },
        });
      }
      if (request.path === "/wallet/mints") {
        return Response.json({ output: { defaultMint: DEFAULT_MINT } });
      }
      if (request.path === "/wallet/send/cashu") {
        if ((request.body as { mintUrl?: string }).mintUrl === OTHER_MINT) {
          return Response.json({ output: { token: "cashu-token" } });
        }
        return Response.json({ error: "Not enough funds available for swap" }, { status: 500 });
      }
      return Response.json({ error: "Unknown endpoint." }, { status: 404 });
    });

    expect(result.exitCode).toBe(0);
    expect(
      result.requests
        .filter((r) => r.path === "/wallet/send/cashu")
        .map((r) => (r.body as { mintUrl?: string }).mintUrl),
    ).toEqual([undefined, ALT_MINT, OTHER_MINT]);
  });

  test("retries an amountless bolt11 invoice across funded mints", async () => {
    const result = await runAgainstProxy(
      ["send", AMOUNTLESS_INVOICE, "--any-mint"],
      sendResponder(
        { [DEFAULT_MINT]: 100, [ALT_MINT]: 5000, [OTHER_MINT]: 0 },
        (request) => {
          if (!(request.body as { mintUrl?: string } | undefined)?.mintUrl) {
            return Response.json({ error: "Insufficient proofs to pay melt quote" }, { status: 500 });
          }
          return Response.json({ output: { message: "Payment sent successfully" } });
        },
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(
      result.requests
        .filter((r) => r.path === "/wallet/send/bolt11")
        .map((r) => (r.body as { mintUrl?: string }).mintUrl),
    ).toEqual([undefined, ALT_MINT]);
  });

  test("stops after exhausting all mints, including the default, once each", async () => {
    const attempts: (string | undefined)[] = [];
    const result = await runAgainstProxy(
      ["send", INVOICE_2000_SATS, "--any-mint"],
      sendResponder({ [DEFAULT_MINT]: 2000, [OTHER_MINT]: 2100, [ALT_MINT]: 2200 }, (request) => {
        attempts.push((request.body as { mintUrl?: string } | undefined)?.mintUrl);
        return Response.json({ error: "Insufficient proofs to pay melt quote after fees" }, { status: 500 });
      }),
    );
    expect(result.exitCode).toBe(1);
    expect(attempts).toEqual([undefined, ALT_MINT, OTHER_MINT]);
    expect(result.stderr).toContain("after fees");
    expect(result.stderr).toContain("Tried every candidate mint");
  });

  for (const error of [
    "Payment pending: Not enough proofs to send",
    "Insufficient balance; payment outcome unknown",
    "Daemon request timed out",
  ]) {
    test(`never retries: ${error}`, async () => {
      const result = await runAgainstProxy(
        ["send", INVOICE_2000_SATS, "--any-mint"],
        sendResponder({ [DEFAULT_MINT]: 2000, [ALT_MINT]: 5000 }, () =>
          Response.json({ error }, { status: 500 }),
        ),
      );
      expect(result.exitCode).toBe(1);
      expect(result.requests.filter((r) => r.path === "/wallet/send/bolt11")).toHaveLength(1);
    });
  }

  test("never switches away from an explicit mint", async () => {
    const result = await runAgainstProxy(
      ["send", "500", "--mint-url", ALT_MINT],
      sendResponder({ [OTHER_MINT]: 5000 }, () =>
        Response.json({ error: "Not enough funds available to send" }, { status: 500 }),
      ),
    );
    expect(result.exitCode).toBe(1);
    expect(result.requests.filter((r) => r.path === "/wallet/send/cashu")).toHaveLength(1);
    expect(result.requests.some((r) => r.path === "/wallet/balance")).toBe(false);
    expect(result.stderr).not.toContain("Tried every candidate mint");
  });

  test("rejects combining --any-mint with --mint-url", async () => {
    const result = await runAgainstProxy(
      ["send", INVOICE_2000_SATS, "--any-mint", "--mint-url", ALT_MINT],
      sendResponder({}, () => Response.json({ output: {} })),
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--any-mint cannot be combined with --mint-url");
  });
});

describe("send mint helpers", () => {
  test("decodes the invoice amount in whole sats", () => {
    expect(
      parseBolt11AmountSats(
        "lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567",
      ),
    ).toBe(2000);
    expect(parseBolt11AmountSats(`lnbc1${"q".repeat(111)}lvhfca`)).toBeUndefined();
    expect(parseBolt11AmountSats("not-an-invoice")).toBeUndefined();
    expect(parseBolt11AmountSats("")).toBeUndefined();
  });

  test("orders alternative mints and excludes the tried mint", () => {
    expect(
      findAlternativeMints(
        {
          "https://default.example": 100,
          "https://small.example": 499,
          "https://tie-b.example": 1000,
          "https://big.example": 5000,
          "https://tie-a.example": 1000,
        },
        ["HTTPS://default.example:443/"],
        500,
      ),
    ).toEqual([
      { mintUrl: "https://big.example", balance: 5000 },
      { mintUrl: "https://tie-a.example", balance: 1000 },
      { mintUrl: "https://tie-b.example", balance: 1000 },
    ]);
  });

  test("treats any funded mint as a candidate when the amount is unknown", () => {
    expect(
      findAlternativeMints(
        { "https://default.example": 100, "https://empty.example": 0, "https://alt.example": 250 },
        ["https://default.example"],
      ),
    ).toEqual([{ mintUrl: "https://alt.example", balance: 250 }]);
    expect(findAlternativeMints({ "https://alt.example": 1000 }, [], 0)).toEqual([]);
  });

  for (const message of [
    "Not enough proofs to send",
    "Insufficient balance: need 2000 sats, have 0 sats available. ",
    "Insufficient balance: need 2000 sats, have 0 sats available. Largest mint balance: 5000 sats from https://alt.example",
    "Not enough funds available to send",
    "Not enough funds available for swap",
    "Insufficient proofs to pay melt quote",
    "Insufficient proofs to pay melt quote after fees",
    "Offline send cannot cover 500 sats without a swap (300 sats available in 2 proofs)",
  ]) {
    test(`recognises insufficiency: ${message}`, () => {
      expect(isInsufficientSendError(message)).toBe(true);
    });
  }

  for (const message of [
    "Payment pending: Not enough proofs to send",
    "Insufficient balance; payment outcome unknown",
    "Daemon request timed out",
    "Insufficient proofs to pay melt quote: quote expired",
    "",
  ]) {
    test(`does not retry on: ${JSON.stringify(message)}`, () => {
      expect(isInsufficientSendError(message)).toBe(false);
    });
  }
});

describe("parseMonthlyLimitSats", () => {
  test("accepts whole non-negative numbers", () => {
    expect(parseMonthlyLimitSats("0")).toEqual({ value: 0 });
    expect(parseMonthlyLimitSats("5000")).toEqual({ value: 5000 });
    expect(parseMonthlyLimitSats("  1200  ")).toEqual({ value: 1200 });
  });

  test("omits the field when no limit was supplied", () => {
    expect(parseMonthlyLimitSats(undefined)).toEqual({});
  });

  test("rejects fractions, negatives and non-numeric values", () => {
    for (const raw of ["-1", "1.5", "1e3", "ten", "", " "]) {
      expect(parseMonthlyLimitSats(raw).error).toBeDefined();
    }
  });

  test("rejects values beyond the safe integer range", () => {
    expect(parseMonthlyLimitSats("9007199254740992").error).toBeDefined();
  });
});

describe("npubs add limit confirmation", () => {
  test("confirms a top-level proxy response and sends the requested limit", async () => {
    const result = await runAgainstProxy(["npubs", "add", TEST_NPUB, "--name", "Alice", "--limit-sats", "5000"], () =>
      Response.json({ npub: "npub-test", role: "user", added: true, monthlyLimitSats: 5000 }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Added npub: npub-test");
    expect(result.stdout).toContain("limit 5000 sats/month");
    expect(result.stderr).not.toContain("Warning");
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]!.body).toMatchObject({ name: "Alice", monthlyLimitSats: 5000 });
  });

  test("still requires a display name before posting", async () => {
    const result = await runAgainstProxy(["npubs", "add", TEST_NPUB, "--limit-sats", "5000"], () =>
      Response.json({ npub: "npub-test", role: "user", added: true, monthlyLimitSats: 5000 }),
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Missing required --name");
    expect(result.requests).toEqual([]);
  });

  test("warns when an older proxy does not confirm the limit", async () => {
    const result = await runAgainstProxy(["npubs", "add", TEST_NPUB, "--name", "Alice", "--limit-sats", "5000"], () =>
      Response.json({ npub: "npub-test", role: "user", added: true }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Added npub: npub-test");
    expect(result.stderr).toContain("did not confirm the monthly limit");
  });

  test("warns when the proxy reports the requested cap as unlimited", async () => {
    const result = await runAgainstProxy(["npubs", "add", TEST_NPUB, "--name", "Alice", "--limit-sats", "5000"], () =>
      Response.json({ npub: "npub-test", role: "user", added: true, monthlyLimitSats: null }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("was requested");
    expect(result.stdout).not.toContain("sats/month");
  });

  test("warns when the proxy reports a different cap", async () => {
    const result = await runAgainstProxy(["npubs", "add", TEST_NPUB, "--name", "Alice", "--limit-sats", "5000"], () =>
      Response.json({ npub: "npub-test", role: "user", added: true, monthlyLimitSats: 1000 }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("limit 1000 sats/month");
    expect(result.stderr).toContain("was requested");
  });

  test("stays quiet when no limit was requested", async () => {
    const result = await runAgainstProxy(["npubs", "add", TEST_NPUB, "--name", "Alice"], () =>
      Response.json({ npub: "npub-test", role: "user", added: true }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("Warning");
    expect(result.requests[0]!.body).not.toHaveProperty("monthlyLimitSats");
  });
});

describe("npubs update monthly limit", () => {
  const updated = (monthlyLimitSats: number | null) =>
    Response.json({
      npub: "npub-test",
      pubkey: TEST_NPUB,
      name: null,
      role: "user",
      monthlyLimitSats,
    });

  test("sends and reports a numeric cap, including zero", async () => {
    for (const sats of [5000, 0]) {
      const result = await runAgainstProxy(
        ["npubs", "update", TEST_NPUB, "--limit-sats", String(sats)],
        () => updated(sats),
      );
      expect(result.exitCode).toBe(0);
      expect(result.requests).toHaveLength(1);
      expect(result.requests[0]!.method).toBe("PATCH");
      expect(result.requests[0]!.body).toMatchObject({ monthlyLimitSats: sats });
      expect(result.stdout).toContain(`limit=${sats} sats/month`);
      expect(result.stderr).not.toContain("Warning");
    }
  });

  test("--clear-limit sends an explicit null and reports unlimited", async () => {
    const result = await runAgainstProxy(["npubs", "update", TEST_NPUB, "--clear-limit"], () =>
      updated(null),
    );
    expect(result.exitCode).toBe(0);
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]!.method).toBe("PATCH");
    const body = result.requests[0]!.body as {
      npub?: string;
      monthlyLimitSats?: number | null;
    };
    // An explicit null is what the proxy needs to clear the cap; omitting the
    // field would be read as "leave it alone".
    expect(body.monthlyLimitSats).toBeNull();
    expect(Object.keys(body).sort()).toEqual(["monthlyLimitSats", "npub"]);
    expect(result.stdout).toContain("limit=unlimited");
    expect(result.stderr).not.toContain("Warning");
  });

  test("rejects conflicting flags before contacting the proxy", async () => {
    const result = await runAgainstProxy(
      ["npubs", "update", TEST_NPUB, "--limit-sats", "5000", "--clear-limit"],
      () => updated(5000),
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("not both");
    expect(result.requests).toEqual([]);
  });

  test("rejects invalid limits before contacting the proxy", async () => {
    for (const raw of ["-1", "1.5", "ten"]) {
      const result = await runAgainstProxy(
        ["npubs", "update", TEST_NPUB, "--limit-sats", raw],
        () => updated(5000),
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Invalid --limit-sats");
      expect(result.requests).toEqual([]);
    }
  });

  test("legacy proxy: warns and reports unknown instead of unlimited", async () => {
    const result = await runAgainstProxy(
      ["npubs", "update", TEST_NPUB, "--name", "Alice", "--limit-sats", "5000"],
      () => Response.json({ npub: "npub-test", pubkey: TEST_NPUB, name: "Alice", role: "user" }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("limit=unknown");
    expect(result.stdout).not.toContain("limit=unlimited");
    expect(result.stderr).toContain("did not confirm the monthly limit");
  });

  test("legacy proxy: reports unknown but does not warn when no limit was requested", async () => {
    const result = await runAgainstProxy(
      ["npubs", "update", TEST_NPUB, "--name", "Alice"],
      () => Response.json({ npub: "npub-test", pubkey: TEST_NPUB, name: "Alice", role: "user" }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("limit=unknown");
    expect(result.stderr).not.toContain("Warning");
  });

  test("warns when a requested cap comes back as a different value", async () => {
    const result = await runAgainstProxy(
      ["npubs", "update", TEST_NPUB, "--limit-sats", "5000"],
      () => updated(1000),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("limit=1000 sats/month");
    expect(result.stderr).toContain("was requested");
  });

  test("--clear-limit warns when the proxy keeps a numeric cap", async () => {
    const result = await runAgainstProxy(["npubs", "update", TEST_NPUB, "--clear-limit"], () =>
      updated(2000),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("limit=2000 sats/month");
    expect(result.stderr).toContain("but unlimited was requested");
  });

  test("--clear-limit warns when the proxy does not report a cap at all", async () => {
    const result = await runAgainstProxy(
      ["npubs", "update", TEST_NPUB, "--clear-limit"],
      () => Response.json({ npub: "npub-test", pubkey: TEST_NPUB, name: null, role: "user" }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("limit=unknown");
    expect(result.stderr).toContain("did not confirm the monthly limit");
  });
});

describe("npubs list monthly limits", () => {
  test("reports capped, unlimited and unknown caps", async () => {
    const result = await runAgainstProxy(["npubs", "list"], () =>
      Response.json({
        npubs: [
          { npub: "npub-capped", name: "Cap", role: "user", monthlyLimitSats: 5000, monthlyUsedSats: 1200 },
          { npub: "npub-free", name: null, role: "user", monthlyLimitSats: null },
          { npub: "npub-legacy", name: null, role: "admin" },
        ],
        monthlyResetAt: 1_790_000_000,
      }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]!.method).toBe("GET");
    expect(result.stdout).toContain('npub-capped [user] "Cap" — limit: 5000 sats/month (1200 used)');
    expect(result.stdout).toContain("npub-free [user] (unnamed) — limit: unlimited");
    expect(result.stdout).toContain(
      "npub-legacy [admin] (unnamed) — limit: unknown (auth proxy does not report spend limits)",
    );
  });
});

/**
 * The npub is the one useful answer when a command has no node to talk to, so
 * these cases spawn the CLI with a config that has an identity but no
 * `daemonUrl`, exactly like a fresh local install.
 */
describe("npub shown without a remote node", () => {
  const secret = generateSecretKey();
  const nsec = nip19.nsecEncode(secret);
  const expectedNpub = npubFromSecretKey(secret);

  /** Run a command against a config dir holding `config.json` contents. */
  async function runWithConfig(
    args: string[],
    config: Record<string, unknown>,
  ) {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), ...args], {
      env: { ...process.env, ROUTSTRD_DIR: dir },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  test("`npubs whoami` prints the npub and exits 0 with no remote node", async () => {
    const result = await runWithConfig(["npubs", "whoami"], { nsec });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(`Your npub: ${expectedNpub}`);
  });

  test("a bare `npubs` prints the npub above the usage block", async () => {
    const result = await runWithConfig(["npubs"], { nsec });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`Your npub: ${expectedNpub}`);
    expect(result.stderr).toContain("Usage: routstrd npubs");
  });

  test("`npubs list` still refuses without a node, but names the npub to add", async () => {
    const result = await runWithConfig(["npubs", "list"], { nsec });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("npubs needs a remote node");
    expect(result.stderr).toContain(`Your npub: ${expectedNpub}`);
  });

  test("`remote` with no URL prints the npub alongside the setup hint", async () => {
    const result = await runWithConfig(["remote"], { nsec });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("No remote node is set up.");
    expect(result.stderr).toContain(`Your npub: ${expectedNpub}`);
    expect(result.stderr).toContain("Pass a URL to set one up");
  });

  test("omits the line entirely when no identity is configured", async () => {
    for (const args of [["npubs", "whoami"], ["npubs"], ["remote"]]) {
      const result = await runWithConfig(args, { port: 8008 });
      expect(result.stdout).not.toContain("Your npub");
      expect(result.stderr).not.toContain("Your npub");
    }
  });
});

/**
 * A URL that is reachable but is not a routstrd daemon — the reported failure
 * was a Cloudron dashboard answering every path with its SPA. Before the probe,
 * `routstrd remote` saved such a URL and every later command died with Bun's
 * `JSON Parse error: Unrecognized token '<'`.
 */
describe("remote URL that is not a daemon", () => {
  const SPA = "<!DOCTYPE html>\n<html><body><div id=app></div></body></html>";

  /** Serve a fixed body/content-type for every request. */
  async function withServer(
    body: string,
    contentType: string,
    status: number,
    run: (origin: string) => Promise<void>,
  ): Promise<void> {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(body, { status, headers: { "content-type": contentType } }),
    });
    try {
      await run(server.url.origin);
    } finally {
      server.stop(true);
    }
  }

  async function runCli(args: string[], config: Record<string, unknown>) {
    const dir = makeTempDir();
    writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), ...args], {
      env: { ...process.env, ROUTSTRD_DIR: dir },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, configPath: join(dir, "config.json") };
  }

  test("`remote` refuses to save it and names the cause", async () => {
    await withServer(SPA, "text/html", 200, async (origin) => {
      const result = await runCli(["remote", origin], { updateCheck: false });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Refusing to set the remote daemon");
      expect(result.stderr).toContain("This looks like a web page, not a routstrd daemon");
      expect(result.stderr).toContain("--force");
      // Nothing was written, so the bad URL cannot leak into later commands.
      expect(JSON.parse(readFileSync(result.configPath, "utf-8")).daemonUrl).toBeUndefined();
    });
  });

  test("`remote --force` saves it without probing", async () => {
    await withServer(SPA, "text/html", 200, async (origin) => {
      const result = await runCli(["remote", origin, "--force"], { updateCheck: false });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain("Skipping the reachability probe");
      expect(JSON.parse(readFileSync(result.configPath, "utf-8")).daemonUrl).toBe(origin);
    });
  });

  test("`remote --force` does not wait on an unreachable host", async () => {
    // The flag exists for a host that cannot be reached from here, so probing
    // would only burn the full timeout before saving.
    const started = Date.now();
    const result = await runCli(["remote", "http://10.255.255.1:9", "--force"], {
      updateCheck: false,
    });

    expect(result.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("`remote` still accepts a routstrd /health", async () => {
    await withServer('{"ok":true}', "application/json", 200, async (origin) => {
      const result = await runCli(["remote", origin], { updateCheck: false });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(result.configPath, "utf-8")).daemonUrl).toBe(origin);
    });
  });

  test("`remote` accepts a JSON 401 from an auth proxy", async () => {
    // The generated npub is unregistered until the operator adds it, so a JSON
    // rejection must not block setup.
    await withServer(
      '{"error":"Missing Authorization header."}',
      "application/json",
      401,
      async (origin) => {
        const result = await runCli(["remote", origin], { updateCheck: false });

        expect(result.exitCode).toBe(0);
        expect(JSON.parse(readFileSync(result.configPath, "utf-8")).daemonUrl).toBe(origin);
      },
    );
  });

  test("a saved dashboard URL fails fast instead of mid-integration", async () => {
    // The regression: `clients add --pi-agent` used to print Bun's raw
    // "JSON Parse error: Unrecognized token '<'" with no hint about the URL.
    await withServer(SPA, "text/html", 200, async (origin) => {
      const result = await runCli(["clients", "add", "--pi-agent"], {
        daemonUrl: origin,
        updateCheck: false,
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("This looks like a web page, not a routstrd daemon");
      expect(result.stderr).not.toContain("Unrecognized token");
    });
  });
});

/**
 * `routstrd models` lists the curated routstr21 list by default; `--all` asks
 * for the daemon's whole catalog. The paths a CLI drives are a contract with
 * the daemon routes, so they are asserted here rather than only in the HTTP
 * tests: a flag that silently does nothing looks identical to a working one
 * from the terminal.
 */
describe("models --all", () => {
  const curated = [{ id: "deepseek-v4.1-flash-1017", name: "DeepSeek", context_length: 128000 }];
  const catalog = [...curated, { id: "unlisted-model", name: "Unlisted", context_length: 8192 }];

  function respond(request: ProxyRequest): Response {
    const all = new URLSearchParams(request.search).get("all");
    return Response.json({
      output: all === "true"
        ? { models: catalog, catalog: "available" }
        : { models: curated, catalog: "routstr21" },
    });
  }

  test("lists only the routstr21 models without the flag", async () => {
    const result = await runAgainstProxy(["models"], respond);
    expect(result.exitCode).toBe(0);
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]!.method).toBe("GET");
    expect(result.requests[0]!.path).toBe("/models");
    expect(result.requests[0]!.search).toBe("");
    expect(result.stdout).toContain("Found 1 routstr21 models");
    expect(result.stdout).toContain("deepseek-v4.1-flash-1017");
    expect(result.stdout).not.toContain("unlisted-model");
  });

  test("asks for the full catalog with --all and labels it as such", async () => {
    const result = await runAgainstProxy(["models", "--all"], respond);
    expect(result.exitCode).toBe(0);
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]!.path).toBe("/models");
    expect(result.stdout).toContain("Found 2 available models");
    expect(result.stdout).toContain("unlisted-model");
    expect(result.stderr).not.toContain("does not support the full model catalog");
    // The curated list is the routable subset; the output must not imply the
    // extra models are routable just because they were published.
    expect(result.stdout).toContain("routstr21 list is the curated");
  });

  test("warns when an older daemon ignores --all and labels the fallback as curated", async () => {
    const result = await runAgainstProxy(["models", "--all"], () =>
      Response.json({ output: { models: curated } }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("does not support the full model catalog");
    expect(result.stdout).toContain("Found 1 routstr21 models");
    expect(result.stdout).not.toContain("available models");
  });

  test("combines --all with --refresh in one request", async () => {
    const result = await runAgainstProxy(["models", "--all", "--refresh"], respond);
    expect(result.exitCode).toBe(0);
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0]!.path).toBe("/models");
    const params = new URLSearchParams(result.requests[0]!.search);
    expect(params.get("all")).toBe("true");
    expect(params.get("refresh")).toBe("true");
  });
});

describe("npubs register bootstrap token", () => {
  const identity = { nsec: nip19.nsecEncode(generateSecretKey()) };

  for (const source of ["flag", "env", "both", "none"] as const) {
    test(`registers directly with token from ${source}`, async () => {
      const token = source === "none" ? null : "one-time-test-token";
      const args = ["npubs", "register", "--name", "Alice"];
      if (source === "flag" || source === "both") args.push("--bootstrap-token", token!);
      const result = await runAgainstProxy(args, (req) => {
        // A hardened proxy denies GET even while its npub table is empty.
        if (req.method === "GET") return Response.json({ error: "not registered" }, { status: 403 });
        expect(req.path).toBe("/npubs");
        expect(req.headers.get("x-routstr-bootstrap-token")).toBe(token);
        expect(req.headers.get("authorization")).toStartWith("Nostr ");
        const body = req.body as { npub: string; name: string };
        expect(body.name).toBe("Alice");
        expect(body.npub).toStartWith("npub1");
        return Response.json({ npub: body.npub, name: body.name, added: true });
      }, {
        config: identity,
        env: source === "env" ? { ROUTSTRD_AUTH_BOOTSTRAP_TOKEN: token! }
          : source === "both" ? { ROUTSTRD_AUTH_BOOTSTRAP_TOKEN: "ignored-env-token" } : {},
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Successfully registered");
      expect(result.requests.map(r => r.method)).toEqual(["POST"]);
      if (token) expect(result.stdout + result.stderr).not.toContain(token);
    });
  }

  test("reports a rejected token without claiming success", async () => {
    const result = await runAgainstProxy(
      ["npubs", "register", "--name", "Alice", "--bootstrap-token", "wrong-token"],
      () => Response.json({ error: "Bootstrap token required", code: "bootstrap_token_required" }, { status: 403 }),
      { config: identity },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout + result.stderr).toContain("Bootstrap token required");
    expect(result.stdout + result.stderr).not.toContain("Successfully registered");
    expect(result.stdout + result.stderr).not.toContain("wrong-token");
    expect(result.requests).toHaveLength(1);
  });

  test("rejects an empty token before making requests", async () => {
    const result = await runAgainstProxy(
      ["npubs", "register", "--name", "Alice", "--bootstrap-token", "   "],
      () => Response.json({}), { config: identity },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Bootstrap token must not be empty");
    expect(result.requests).toHaveLength(0);
  });

  test("does not attach the environment token to npubs list", async () => {
    const result = await runAgainstProxy(["npubs", "list"], (req) => {
      expect(req.headers.has("x-routstr-bootstrap-token")).toBe(false);
      return Response.json({ npubs: [] });
    }, { config: identity, env: { ROUTSTRD_AUTH_BOOTSTRAP_TOKEN: "secret-test-token" } });
    expect(result.exitCode).toBe(0);
  });
});

describe("providers TEE commands", () => {
  const claiming = "https://claiming.example";
  const plain = "https://plain.example";
  const tee = { mode: "required" };

  test("tee shows the active mode", async () => {
    const result = await runAgainstProxy(["providers", "tee"], () => Response.json({ output: tee }));
    expect(result.exitCode).toBe(0);
    expect(result.requests.map(({ method, path }) => [method, path])).toEqual([["GET", "/providers/tee"]]);
    expect(result.stdout).toContain("TEE: required");
    expect(result.stdout).not.toContain("appraised per request");
  });

  test("tee-only aliases required and forwards force; a daemon warning is printed", async () => {
    for (const [arg, mode, warning] of [
      ["tee-only", "required", undefined],
      ["auto", "auto", "no origins discovered yet; attestation is inactive"],
    ] as const) {
      const force = mode === "required";
      const result = await runAgainstProxy(["providers", "tee", arg, ...(force ? ["--force"] : [])], () =>
        Response.json({ output: { mode, warning } }));
      expect(result.exitCode).toBe(0);
      expect(result.requests).toHaveLength(1);
      expect(result.requests[0]).toMatchObject({ method: "POST", path: "/providers/tee", body: { mode, force } });
      expect(result.stdout).toContain("future requests; in-flight work keeps its starting policy");
      if (warning) expect(result.stdout).toContain(warning);
    }
  });

  test("providers list marks every row that attestation applies to", async () => {
    const result = await runAgainstProxy(["providers", "list"], () => Response.json({ output: {
      tee, disabledCount: 0, totalCount: 2,
      providers: [
        { index: 1, baseUrl: claiming, disabled: false, tee: true, teeEligible: true },
        { index: 2, baseUrl: plain, disabled: false, tee: false, teeEligible: false },
      ],
    } }));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("TEE: required");
    expect(result.stdout).toContain(`${claiming} [TEE claim]`);
    expect(result.stdout).toContain(`${plain} [TEE-ineligible]`);
  });
});

// --- routstrd image -------------------------------------------------------
//
// The image models live behind POST /v1/images/generations and are absent from
// the curated /v1/models list, so these tests pin both halves of that contract:
// the command reads GET /models?all=true for the catalogue, and the request it
// sends is an images-API body rather than a chat body.

const IMAGE_CATALOG = {
  models: [
    {
      id: "z-image-turbo",
      architecture: { input_modalities: ["text"], output_modalities: ["image"] },
      sats_pricing: { image_output: 18.616 },
      image_pricing: { resolutions: [] },
      enabled: true,
    },
    {
      id: "kling-v4-text-to-image",
      architecture: { input_modalities: ["text"], output_modalities: ["image"] },
      sats_pricing: { image_output: 223.396 },
      image_pricing: { resolutions: ["2K", "4K"], default_resolution: "2K" },
      enabled: true,
    },
    {
      id: "gpt-5.4-image-2",
      architecture: {
        input_modalities: ["text", "image"],
        output_modalities: ["text", "image"],
      },
      sats_pricing: { image_output: 1 },
      enabled: true,
    },
  ],
};

/** Settled usage rows, stamped when asked so they always post-date the request. */
function imageUsage(modelId: string) {
  return {
    output: [
      {
        timestamp: Date.now(),
        modelId,
        baseUrl: "https://routstr.example/",
        satsCost: 18.616,
        requestId: "req-image-1",
      },
    ],
  };
}

/**
 * Routes the image command uses, off a fake provider-facing proxy. The usage row
 * names whichever model the request just called, so the cost lookup settles on
 * the first poll instead of waiting out its retries.
 */
function imageProxy(
  images: unknown[] = [{ b64_json: Buffer.from("fake-png-bytes").toString("base64") }],
  imageCuration?: {
    models: string[];
    groups: Array<{ name: string; models: string[] }>;
  },
) {
  let lastModel = "z-image-turbo";
  return (request: ProxyRequest) => {
    switch (request.path) {
      case "/models":
        return Response.json({
          output: {
            ...IMAGE_CATALOG,
            ...(imageCuration ? { imageCuration } : {}),
          },
        });
      case "/v1/images/generations":
        lastModel = (request.body as { model?: string } | undefined)?.model ?? lastModel;
        return Response.json({ created: 1, data: images });
      case "/usage":
        return Response.json(imageUsage(lastModel));
      case "/clients":
        return Response.json({
          output: { clients: [{ id: "pi-agent", name: "Pi Agent", apiKey: "sk-test-key" }] },
        });
      default:
        return Response.json({ error: "Unknown endpoint." }, { status: 404 });
    }
  };
}

describe("routstrd image", () => {
  test("picks the cheapest prompt-only model and writes the image", async () => {
    const dir = makeTempDir();
    const target = join(dir, "apple.png");
    const result = await runAgainstProxy(
      ["image", "a red apple", "-o", target, "--json"],
      imageProxy(),
    );

    expect(result.exitCode).toBe(0);
    const summary = JSON.parse(result.stdout);
    // A chat model that also emits images is not an images-API model, and the
    // cheap edit-style rows cannot be driven by a prompt alone.
    expect(summary.model).toBe("z-image-turbo");
    expect(summary.prompt).toBe("a red apple");
    expect(summary.count).toBe(1);
    expect(summary.images).toEqual([{ path: target, bytes: 14, format: "png" }]);
    expect(summary.sats).toBe(18.616);
    expect(summary.provider).toBe("https://routstr.example/");

    expect(readFileSync(target).toString()).toBe("fake-png-bytes");

    const request = result.requests.find((req) => req.path === "/v1/images/generations");
    expect(request?.body).toEqual({ model: "z-image-turbo", prompt: "a red apple" });
    // No client key by default: the daemon wallet pays, not a client balance.
    expect(request?.headers.has("authorization")).toBe(false);
  });

  test("sends the model flags, pin, and client key it was given", async () => {
    const dir = makeTempDir();
    const bytes = Buffer.from("second-fake-image").toString("base64");
    const result = await runAgainstProxy(
      [
        "image",
        "a cat",
        "-m",
        "kling-v4-text-to-image",
        "-n",
        "2",
        "-s",
        "2K",
        "-r",
        "16:9",
        "--format",
        "webp",
        "--provider",
        "https://routstr.otrta.me/",
        "--client",
        "pi-agent",
        "-o",
        `${dir}/`,
      ],
      imageProxy([{ b64_json: bytes }, { b64_json: bytes }]),
    );

    expect(result.exitCode).toBe(0);
    const request = result.requests.find((req) => req.path === "/v1/images/generations");
    expect(request?.body).toEqual({
      model: "kling-v4-text-to-image",
      prompt: "a cat",
      n: 2,
      size: "2K",
      aspect_ratio: "16:9",
      output_format: "webp",
    });
    expect(request?.headers.get("x-routstr-provider")).toBe("https://routstr.otrta.me/");
    // Not `Authorization`: a remote daemon's NIP-98 signature sets that header,
    // and writing a Bearer token here would be replaced without a word.
    expect(request?.headers.get("x-api-key")).toBe("sk-test-key");

    const written = readdirSync(dir).filter((name) => name.endsWith(".webp")).sort();
    expect(written).toHaveLength(2);
    expect(written[0]).toMatch(/^rout-image-\d{8}-\d{6}-1\.webp$/);
    expect(written[1]).toMatch(/-2\.webp$/);
    expect(result.stdout).toContain("Generated 2 images with kling-v4-text-to-image");
  });

  test("renames the file when the provider ignores the requested format", async () => {
    const dir = makeTempDir();
    // Recraft answers WebP for a plain prompt, so a .png name would be a lie.
    const webp = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from("WEBPVP8 "),
    ]);
    const result = await runAgainstProxy(
      ["image", "a cat", "-o", join(dir, "cat.png")],
      imageProxy([{ b64_json: webp.toString("base64") }]),
    );

    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(dir, "cat.webp"))).toEqual(webp);
    expect(readdirSync(dir)).toEqual(["cat.webp"]);
    expect(result.stderr).toContain("Note: wrote");
    expect(result.stderr).toContain("WEBP, not PNG");
    expect(result.stdout).toContain("cat.webp");
  });

  test("numbers a corrected name instead of clobbering an existing file", async () => {
    const dir = makeTempDir();
    const existing = join(dir, "cat.webp");
    writeFileSync(existing, "existing-webp");
    const webp = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from("WEBPVP8 "),
    ]);
    const result = await runAgainstProxy(
      ["image", "a cat", "-o", join(dir, "cat.png")],
      imageProxy([{ b64_json: webp.toString("base64") }]),
    );

    expect(result.exitCode).toBe(0);
    // The explicit name may overwrite what it names, but the corrected
    // `.webp` name was invented here and must not destroy the existing file.
    expect(readFileSync(existing).toString()).toBe("existing-webp");
    expect(readFileSync(join(dir, "cat-1.webp"))).toEqual(webp);
    expect(result.stderr).toContain("already exists");
    expect(result.stdout).toContain("cat-1.webp");
  });

  test("protects corrected names in a numbered batch", async () => {
    const dir = makeTempDir();
    const first = join(dir, "cat-1.webp");
    const second = join(dir, "cat-2.webp");
    writeFileSync(first, "existing-webp-1");
    writeFileSync(second, "existing-webp-2");
    const webp = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from("WEBPVP8 "),
    ]);
    const result = await runAgainstProxy(
      ["image", "a cat", "-n", "2", "-o", join(dir, "cat.png")],
      imageProxy([
        { b64_json: webp.toString("base64") },
        { b64_json: webp.toString("base64") },
      ]),
    );

    expect(result.exitCode).toBe(0);
    // Numbered names built from the caller's `.png` stem are invented too, so
    // neither may overwrite an unrelated `.webp` file on disk.
    expect(readFileSync(first).toString()).toBe("existing-webp-1");
    expect(readFileSync(second).toString()).toBe("existing-webp-2");
    expect(readFileSync(join(dir, "cat-1-1.webp"))).toEqual(webp);
    expect(readFileSync(join(dir, "cat-2-1.webp"))).toEqual(webp);
    expect(result.stderr).toContain("already exists");
    expect(result.stderr).toContain("WEBP, not PNG");
    expect(result.stdout).toContain("cat-1-1.webp");
    expect(result.stdout).toContain("cat-2-1.webp");
  });

  test("retries once without decorations the upstream rejects", async () => {
    const dir = makeTempDir();
    // Venice's images schema rejects `aspect_ratio` with a 400 while accepting
    // `size`, so the second attempt is the one that produces an image.
    const result = await runAgainstProxy(
      ["image", "a cat", "-r", "16:9", "-o", join(dir, "cat.png")],
      (request) => {
        if (request.path === "/models") return Response.json({ output: IMAGE_CATALOG });
        if (request.path === "/usage") return Response.json(imageUsage("z-image-turbo"));
        if (request.path === "/v1/images/generations") {
          const body = request.body as Record<string, unknown>;
          if (body.aspect_ratio !== undefined) {
            return Response.json(
              { error: "Upstream returned HTTP 400" },
              { status: 400 },
            );
          }
          return Response.json({
            created: 1,
            data: [{ b64_json: Buffer.from("fake-png-bytes").toString("base64") }],
          });
        }
        return Response.json({ error: "Unknown endpoint." }, { status: 404 });
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("rejected aspect_ratio");
    const attempts = result.requests.filter(
      (request) => request.path === "/v1/images/generations",
    );
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.body).toHaveProperty("aspect_ratio", "16:9");
    expect(attempts[1]?.body).not.toHaveProperty("aspect_ratio");
    expect(readFileSync(join(dir, "cat.png")).toString()).toBe("fake-png-bytes");
  });

  test("does not retry a prompt-only request", async () => {
    const result = await runAgainstProxy(
      ["image", "a cat", "-o", join(makeTempDir(), "cat.png")],
      (request) => {
        if (request.path === "/models") return Response.json({ output: IMAGE_CATALOG });
        if (request.path === "/v1/images/generations") {
          return Response.json({ error: "Upstream refused" }, { status: 400 });
        }
        return Response.json({ error: "Unknown endpoint." }, { status: 404 });
      },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Upstream refused");
    expect(
      result.requests.filter((request) => request.path === "/v1/images/generations"),
    ).toHaveLength(1);
  });

  test("writes the raw bytes to stdout with -o -", async () => {
    const result = await runAgainstProxy(["image", "a dot", "-o", "-"], imageProxy());

    expect(result.exitCode).toBe(0);
    // Nothing but the image may reach stdout: the summary moves to stderr.
    expect(result.stdout).toBe("fake-png-bytes");
    expect(result.stderr).toContain("Generated 1 image with z-image-turbo");
    expect(result.stderr).toContain("Cost: 18.616 sats");
  });

  test("prints the nested proxy error instead of [object Object]", async () => {
    const result = await runAgainstProxy(["image", "x", "-m", "kling-v4-text-to-image", "-o", join(makeTempDir(), "x.png")], () =>
      Response.json(
        {
          error: {
            type: "all_providers_failed",
            message: "Model 'kling-v4-text-to-image' requires the images API",
            errors: [],
          },
        },
        { status: 400 },
      ),
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("requires the images API");
    expect(result.stderr).not.toContain("[object Object]");
  });

  test("lists image models without spending sats", async () => {
    const result = await runAgainstProxy(["image", "--list"], imageProxy());

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("2 image models in the provider catalogue");
    expect(result.stdout).toContain("z-image-turbo");
    expect(result.stdout).toContain("kling-v4-text-to-image");
    expect(result.stdout).toContain("2K, 4K");
    // The chat model that also returns images is not an images-API model.
    expect(result.stdout).not.toContain("gpt-5.4-image-2");
    expect(result.requests.some((req) => req.path === "/v1/images/generations")).toBe(false);
  });

  test("--list ignores output-only option validation", async () => {
    const result = await runAgainstProxy(
      ["image", "--list", "-o", "-", "-n", "2", "--format", "nonsense"],
      imageProxy(),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("image models");
    expect(result.requests.some((req) => req.path === "/v1/images/generations")).toBe(false);
  });

  test("lists recommended models first with their group label", async () => {
    const result = await runAgainstProxy(
      ["image", "--list"],
      imageProxy(undefined, {
        models: ["kling-v4-text-to-image", "z-image-turbo"],
        groups: [
          { name: "Best", models: ["kling-v4-text-to-image"] },
          { name: "Cheapest", models: ["z-image-turbo"] },
        ],
      }),
    );

    expect(result.exitCode).toBe(0);
    const lines = result.stdout.split("\n");
    const kling = lines.findIndex((line) => line.includes("kling-v4-text-to-image"));
    const turbo = lines.findIndex((line) => line.includes("z-image-turbo"));
    // Recommended order beats price order: Kling is pricier but curated first.
    expect(kling).toBeGreaterThan(-1);
    expect(kling).toBeLessThan(turbo);
    expect(lines[kling]).toContain("Best");
    expect(lines[turbo]).toContain("Cheapest");
  });

  test("calls the first recommended model when --model is omitted", async () => {
    const dir = makeTempDir();
    const result = await runAgainstProxy(
      ["image", "a cat", "-o", join(dir, "cat.png"), "--json"],
      imageProxy(undefined, {
        models: ["kling-v4-text-to-image", "z-image-turbo"],
        groups: [{ name: "Best", models: ["kling-v4-text-to-image"] }],
      }),
    );

    expect(result.exitCode).toBe(0);
    const request = result.requests.find((req) => req.path === "/v1/images/generations");
    expect(request?.body).toMatchObject({ model: "kling-v4-text-to-image" });
  });

  test("falls back to the cheapest model when no curation is published", async () => {
    const dir = makeTempDir();
    const result = await runAgainstProxy(
      ["image", "a cat", "-o", join(dir, "cat.png"), "--json"],
      imageProxy(),
    );

    expect(result.exitCode).toBe(0);
    const request = result.requests.find((req) => req.path === "/v1/images/generations");
    expect(request?.body).toMatchObject({ model: "z-image-turbo" });
  });

  test("refuses a missing prompt before spending sats", async () => {
    const result = await runAgainstProxy(["image"], imageProxy());

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("A prompt is required");
    expect(result.requests).toEqual([]);
  });

  test("rejects malformed counts before touching the daemon", async () => {
    for (const count of ["2.5", "2abc", "abc", "0", "-1"]) {
      const result = await runAgainstProxy(
        ["image", "a cat", "--count", count],
        imageProxy(),
        // Unreachable on purpose: a probe would fail with a connection error
        // instead of the validation message if this ran before validation.
        { config: { daemonUrl: "http://127.0.0.1:1" } },
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Invalid --count");
      expect(result.requests).toEqual([]);
    }
  });

  test("rejects --count > 1 with stdout output before spending sats", async () => {
    const result = await runAgainstProxy(
      ["image", "a cat", "--count", "2", "-o", "-"],
      imageProxy(),
      { config: { daemonUrl: "http://127.0.0.1:1" } },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--output - can only write one image");
    expect(result.requests).toEqual([]);
  });

  test("keeps the client key when NIP-98 takes the Authorization header", async () => {
    // A remote daemon is signed with NIP-98, which *sets* Authorization inside
    // callDaemonUrl. A Bearer client key would be silently dropped there and the
    // charge would land on the daemon wallet instead of the named client.
    const dir = makeTempDir();
    const result = await runAgainstProxy(
      ["image", "a cat", "--client", "pi-agent", "-o", join(dir, "cat.png")],
      imageProxy(),
      { config: { nsec: nip19.nsecEncode(generateSecretKey()) } },
    );

    expect(result.exitCode).toBe(0);
    const request = result.requests.find((req) => req.path === "/v1/images/generations");
    expect(request?.headers.get("authorization")).toStartWith("Nostr ");
    expect(request?.headers.get("x-api-key")).toBe("sk-test-key");
  });

  test("fetches an image the provider returns as a URL", async () => {
    const dir = makeTempDir();
    const png = Buffer.from("url-png-bytes");
    const imageServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(png, { headers: { "content-type": "image/png" } }),
    });
    try {
      const result = await runAgainstProxy(
        ["image", "a cat", "-o", join(dir, "cat.png")],
        (request) => {
          if (request.path === "/models") return Response.json({ output: IMAGE_CATALOG });
          if (request.path === "/usage") return Response.json(imageUsage("z-image-turbo"));
          if (request.path === "/v1/images/generations") {
            return Response.json({ created: 1, data: [{ url: `${imageServer.url}cat.png` }] });
          }
          return Response.json({ error: "Unknown endpoint." }, { status: 404 });
        },
      );

      expect(result.exitCode).toBe(0);
      expect(readFileSync(join(dir, "cat.png"))).toEqual(png);
    } finally {
      imageServer.stop(true);
    }
  });

  test("refuses an image URL it will not fetch", async () => {
    const result = await runAgainstProxy(
      ["image", "a cat", "-o", join(makeTempDir(), "cat.png")],
      (request) => {
        if (request.path === "/models") return Response.json({ output: IMAGE_CATALOG });
        if (request.path === "/v1/images/generations") {
          return Response.json({ created: 1, data: [{ url: "file:///etc/passwd" }] });
        }
        return Response.json({ error: "Unknown endpoint." }, { status: 404 });
      },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("only http(s) is supported");
  });

  test("refuses an image URL that declares itself too large", async () => {
    // A raw socket, because Bun rewrites `content-length` for an empty Response:
    // the point here is a peer that *declares* 96 MB, and the CLI must refuse on
    // the header alone, before it reads a byte.
    const big = createServer((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 100663296\r\n\r\n");
    });
    await new Promise<void>((resolve) => big.listen(0, "127.0.0.1", resolve));
    const port = (big.address() as { port: number }).port;
    try {
      const result = await runAgainstProxy(
        ["image", "a cat", "-o", join(makeTempDir(), "cat.png")],
        (request) => {
          if (request.path === "/models") return Response.json({ output: IMAGE_CATALOG });
          if (request.path === "/v1/images/generations") {
            return Response.json({
              created: 1,
              data: [{ url: `http://127.0.0.1:${port}/cat.png` }],
            });
          }
          return Response.json({ error: "Unknown endpoint." }, { status: 404 });
        },
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("over the 64.0 MB limit");
    } finally {
      big.close();
    }
  });

  test("warns about a resolution the model does not advertise", async () => {
    const result = await runAgainstProxy(
      ["image", "x", "-m", "kling-v4-text-to-image", "-s", "1K", "-o", "-"],
      imageProxy(),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("advertises 2K, 4K — '1K' may be rejected upstream");
  });
});
