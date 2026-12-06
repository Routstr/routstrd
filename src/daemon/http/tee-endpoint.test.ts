import { describe, expect, it, mock, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnclavaTrust, type EnclavaProviderPin } from "@routstr/sdk/bun";
import { finalizeEvent, getPublicKey } from "nostr-tools";
import { createDaemonRequestHandler } from "./index";
import type { TeeMode } from "../enclava";

/**
 * D4 over HTTP: the switch opens no socket, two switches serialize so the
 * stored mode and the client agree, refusals are atomic, and the `tee` surface
 * on /status and /providers is additive.
 */

function makeReq(method: string, path: string, body?: unknown) {
  const req = new EventEmitter() as any;
  req.method = method;
  req.url = path;
  req.headers = { host: "localhost", "content-type": "application/json" };
  // The handler reads a body for POST; deliver it as one chunk then end.
  process.nextTick(() => {
    if (body !== undefined) req.emit("data", Buffer.from(JSON.stringify(body)));
    req.emit("end");
  });
  return req;
}

function makeRes() {
  const res: any = {
    status: 0,
    body: "",
    headers: {} as Record<string, string>,
    writeHead(status: number, headers?: Record<string, string>) {
      res.status = status;
      Object.assign(res.headers, headers ?? {});
      return res;
    },
    end(chunk?: string) {
      if (chunk) res.body += chunk;
      return res;
    },
    setHeader() {},
    json() {
      return JSON.parse(res.body);
    },
  };
  return res;
}

const PIN_A: EnclavaProviderPin = {
  origin: "https://a.example", coordinate: `38421:${"aa".repeat(32)}:1`,
  releasePubkey: "aa".repeat(32), imageRepository: "ghcr.io/routstr/core",
  appraiser: async () => { throw new Error("an admin switch must not appraise"); },
};

/** A client stub that records the mode it is told to hold. */
function clientStub(initial: TeeMode = "off") {
  let mode = initial;
  return {
    getEnclavaMode: () => mode,
    setEnclavaMode: (next: typeof mode) => {
      mode = next;
    },
    primeEnclavaProviders: mock(async () => { throw new Error("the switch must not prime"); }),
  };
}

interface Harness {
  enabled: string[];
  /** Every adapter method that could touch the network throws. */
  network: ReturnType<typeof mock>;
  handle: (method: string, path: string, body?: unknown) => Promise<any>;
}

function harness(options: {
  client: ReturnType<typeof clientStub>;
  pins?: EnclavaProviderPin[];
  manuallyDisabled?: string[];
  readIdentity?: (coordinate: string, origin: string) => unknown;
  persist?: (mode: TeeMode) => void;
}): Harness {
  const enabled: string[] = [];
  const network = mock(() => {
    throw new Error("network touched during the switch");
  });
  const discoveryAdapter = {
    getManuallyEnabledProviders: () => enabled,
    setManuallyEnabledProviders: (origins: string[]) => {
      enabled.length = 0;
      enabled.push(...origins);
    },
    getManuallyDisabledProviders: () => options.manuallyDisabled ?? [],
    getDisabledProviders: () => [],
    getBaseUrlsList: () => ["https://a.example/", "https://b.example/"],
    getCachedModels: () => ({}),
    getProviderLastUpdate: () => 0,
    // Anything that would reach a relay or a mint:
    bootstrapProviders: network,
    fetchModels: network,
    queryRelays: network,
  };
  const handler = createDaemonRequestHandler({
    store: { getState: () => ({ setManuallyEnabledProviders: () => {}, baseUrlsList: discoveryAdapter.getBaseUrlsList() }) },
    discoveryAdapter,
    walletAdapter: { getBalances: network },
    modelManager: {
      getBaseUrls: () => ["https://a.example/", "https://b.example/"],
      readEnclavaIdentity: options.readIdentity ?? (() => { throw new Error("no stored evidence"); }),
      primeEnclavaIdentity: network,
      getNostrEvents: network,
    },
    refundClient: options.client,
    enclavaPins: options.pins ?? [],
    enclavaOrigins: () => ["https://a.example", "https://b.example"],
    primeEnclavaProviders: network,
    persistTeeMode: options.persist ?? (() => {}),
    getRoutstr21Models: async () => [],
    ensureProvidersBootstrapped: network,
    providerManager: {},
    usageTrackingDriver: { list: async () => [], aggregate: async () => [] },
    server: { close: () => {} },
    provider: null,
  } as any);
  return {
    enabled,
    network,
    handle: async (method, path, body) => {
      const res = makeRes();
      await handler(makeReq(method, path, body), res);
      return res;
    },
  };
}

describe("POST /providers/tee", () => {
  it.each([{ mode: "on" }, null])("rejects an invalid mode payload with 400 and changes nothing", async (body) => {
    const client = clientStub();
    const { handle } = harness({ client });
    const res = await handle("POST", "/providers/tee", body);
    expect(res.status).toBe(400);
    expect(client.getEnclavaMode()).toBe("off");
  });

  it("opens no socket: adapter methods that would touch the network are never called", async () => {
    const client = clientStub();
    const { handle, network } = harness({ client, pins: [PIN_A] });
    const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(network, { preconnect: network }));
    try {
      const refused = await handle("POST", "/providers/tee", { mode: "required" });
      expect(refused.status).toBe(409);
      expect(refused.json()).toMatchObject({ error_type: "tee_identity_unverified", identities: [
        { origin: PIN_A.origin, code: "ENCLAVA_IDENTITY_UNAVAILABLE", reason: expect.any(String) },
      ] });
      const forced = await handle("POST", "/providers/tee", { mode: "required", force: true });
      expect(forced.status).toBe(200);
      expect(network).not.toHaveBeenCalled();
      expect(client.primeEnclavaProviders).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it("requires the signed node tag for the pinned origin, without resolving a release or appraising", async () => {
    const nodeKey = new Uint8Array(32).fill(1);
    const teamKey = new Uint8Array(32).fill(2);
    const created_at = Math.floor(Date.now() / 1000);
    const { origin, imageRepository } = PIN_A;
    const image_digest = `sha256:${"bb".repeat(32)}`;
    const release = finalizeEvent({ kind: 8428, created_at, tags: [], content: JSON.stringify({
      schema: "routstr.enclava-image-release.v2", scheme: "enclava-tee", image: `${imageRepository}@${image_digest}`,
      image_digest, platform: {
        measurement: "1".repeat(96), runtime_class: "kata-qemu-snp", platform_release_version: "test-platform-1",
        attestation_proxy_digest: `sha256:${"2".repeat(64)}`, caddy_digest: `sha256:${"3".repeat(64)}`,
        policy_signing_pubkey: "4".repeat(64),
        provenance_builder_id: "https://github.com/Routstr/routstr-core/actions/runs/123/attempts/1",
      },
    }) }, teamKey);
    const pins = await loadEnclavaTrust({ pins: [{ origin, imageRepository,
      coordinate: `38421:${getPublicKey(nodeKey)}:1`, releasePubkey: release.pubkey,
    }] });
    // The listing names only the scheme and origin; the release is resolved
    // per request, so no release id appears in the tag or the pin.
    const tags = [["d", "1"], ["u", origin], ["attestation", "enclava-tee", origin]];
    const listing = (tags: string[][]) => finalizeEvent({ kind: 38421, created_at, content: "", tags }, nodeKey);
    let announcement = listing(tags);
    const client = clientStub();
    const { handle, network } = harness({ client, pins,
      readIdentity: () => ({ announcement }),
    });
    const switchRequired = () => handle("POST", "/providers/tee", { mode: "required" });

    const missingTag = await switchRequired();
    expect(missingTag.status).toBe(409);
    expect(missingTag.json()).toMatchObject({ error_type: "tee_identity_unverified" });
    expect(client.getEnclavaMode()).toBe("off");

    // Only the node operator publishes a new listing; no team release changes.
    announcement = listing([...tags, ["enclava-node-v1", origin, "b7ce61ba-c388-4643-84de-59b7df50cd47",
      "eadd68ac-58ce-4a51-84bc-d926464d0c77", "cd".repeat(32)]]);
    expect((await switchRequired()).status).toBe(200);
    expect(client.getEnclavaMode()).toBe("required");
    expect(network).not.toHaveBeenCalled();

    // The readiness surface reports the signed listing it checked, not an
    // image digest: release resolution and appraisal happen per request.
    const tee = await handle("GET", "/providers/tee");
    expect(tee.status).toBe(200);
    expect(tee.json().output.identities).toEqual([
      { ok: true, origin, listingId: announcement.id },
    ]);
  });

  it("serializes two concurrent switches so the stored mode equals the client mode", async () => {
    const client = clientStub();
    const persisted: TeeMode[] = [];
    const { handle } = harness({ client, persist: (mode) => {
      expect(client.getEnclavaMode()).toBe(mode);
      persisted.push(mode);
    } });
    const [first, second] = await Promise.all([
      handle("POST", "/providers/tee", { mode: "auto" }),
      handle("POST", "/providers/tee", { mode: "exclude" }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(persisted).toEqual(["auto", "exclude"]);
    expect(client.getEnclavaMode()).toBe(persisted.at(-1)!);
  });

  it("reports identity mismatch for each pin, rolls back enables, and allows force", async () => {
    const client = clientStub();
    const pins = [PIN_A, { ...PIN_A, origin: "https://b.example" }];
    // A referenced release outside the pin (the real SDK verifier rejects it).
    const readIdentity = mock(() => ({ release: { pubkey: "bb".repeat(32) }, releaseId: "0".repeat(64) }));
    const { handle, enabled } = harness({ client, pins, readIdentity });
    const refused = await handle("POST", "/providers/tee", { mode: "required" });
    expect(refused.status).toBe(409);
    expect(refused.json()).toMatchObject({ error_type: "tee_identity_unverified", identities: pins.map(({ origin }) => ({
      origin, code: "ENCLAVA_IDENTITY_MISMATCH", reason: expect.stringContaining(origin),
    })) });
    expect(enabled).toEqual([]);
    expect(client.getEnclavaMode()).toBe("off");
    const forced = await handle("POST", "/providers/tee", { mode: "required", force: true });
    expect(forced.status).toBe(200);
    expect(forced.json().output.warning).toContain("requests to them may be refused");
    expect(enabled).toEqual(pins.map(({ origin }) => origin));
    expect(client.getEnclavaMode()).toBe("required");
  });

  it("cannot force required when every pin was manually disabled", async () => {
    const client = clientStub();
    const { handle, enabled } = harness({ client, pins: [PIN_A], manuallyDisabled: [`${PIN_A.origin}/`] });
    const response = await handle("POST", "/providers/tee", { mode: "required", force: true });
    expect(response.status).toBe(409);
    expect(response.json().error_type).toBe("tee_no_eligible_origin");
    expect(client.getEnclavaMode()).toBe("off");
    expect(enabled).toEqual([]);
  });

  it("a refused required switch leaves the client on its previous mode", async () => {
    const client = clientStub("auto");
    const { handle } = harness({ client, pins: [] });
    const res = await handle("POST", "/providers/tee", { mode: "required" });
    expect(res.status).toBe(409);
    expect(res.json().error_type).toBe("tee_requires_trust");
    expect(client.getEnclavaMode()).toBe("auto");
  });
});

it("GET /providers/tee reports stored evidence and never primes", async () => {
  const client = clientStub("required");
  const { handle, network } = harness({ client, pins: [PIN_A] });
  const res = await handle("GET", "/providers/tee");
  expect(res.status).toBe(200);
  expect(res.json().output).toMatchObject({
    mode: "required", pinned: [PIN_A.origin], eligible: [PIN_A.origin],
    identities: [{ ok: false, origin: PIN_A.origin, code: "ENCLAVA_IDENTITY_UNAVAILABLE" }],
  });
  expect(network).not.toHaveBeenCalled();
  expect(client.primeEnclavaProviders).not.toHaveBeenCalled();
});

describe("the tee surface is additive", () => {
  it("/status keeps every existing key and adds tee", async () => {
    const client = clientStub("required");
    const { handle } = harness({ client, pins: [PIN_A] });
    const res = await handle("GET", "/status");
    expect(res.status).toBe(200);
    const output = res.json().output;
    // Existing keys survive.
    expect(output.daemon).toBe("running");
    expect(output).toHaveProperty("wallet");
    expect(output).toHaveProperty("mode");
    expect(output.tee).toEqual({ mode: "required", pinned: ["https://a.example"], eligible: ["https://a.example"] });
  });

  it("/providers keeps its shape and adds a top-level tee block", async () => {
    const client = clientStub("required");
    const { handle } = harness({ client, pins: [PIN_A] });
    const res = await handle("GET", "/providers?all=1");
    expect(res.status).toBe(200);
    const output = res.json().output;
    expect(Array.isArray(output.providers)).toBe(true);
    for (const key of ["disabledCount", "totalCount", "reachableCount", "unreachableCount", "hiddenCount", "includeUnreachable"]) {
      expect(output).toHaveProperty(key);
    }
    expect(output.tee.mode).toBe("required");
    expect(output.tee.eligible).toEqual([PIN_A.origin]);
    expect(output.providers).toMatchObject([
      { baseUrl: `${PIN_A.origin}/`, tee: true, teeEligible: true },
      { baseUrl: "https://b.example/", tee: false, teeEligible: false },
    ]);
  });
});


async function withRestartDaemon(run: (ctx: {
  dir: string; file: string; url: string;
  start: () => Promise<{ mode: string; pinned: string[] }>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "routstrd-tee-restart-"));
  const file = join(dir, "config.json");
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = reservation;
  reservation.stop(true);
  const url = `http://127.0.0.1:${port}/providers/tee`;
  const launch = () => Bun.spawn([
    process.execPath, join(import.meta.dir, "../../../tests/fixtures/tee-restart-daemon.ts"),
  ], { env: { ...process.env, ROUTSTRD_DIR: dir, COCOD_DIR: join(dir, "legacy") }, stderr: "pipe", stdout: "ignore" });
  const running = async (proc: ReturnType<typeof launch>) => {
    for (let i = 0; i < 100; i++) {
      if (proc.exitCode !== null) throw new Error(await new Response(proc.stderr).text());
      const res = await fetch(url, { signal: AbortSignal.timeout(250) }).catch(() => undefined);
      if (res?.ok) return (await res.json() as { output: { mode: string; pinned: string[] } }).output;
      await Bun.sleep(20);
    }
    throw new Error("daemon did not start");
  };
  const stop = async (proc: ReturnType<typeof launch>) => { proc.kill(); await proc.exited; };
  let proc: ReturnType<typeof launch> | undefined;
  try {
    await writeFile(file, JSON.stringify({ port, host: "127.0.0.1", relays: ["ws://127.0.0.1:1"], updateCheck: false, autoRefresh: { enabled: false } }));
    await run({ dir, file, url, start: async () => {
      if (proc) await stop(proc);
      proc = launch();
      return running(proc);
    } });
  } finally {
    if (proc && proc.exitCode === null) await stop(proc);
    await rm(dir, { recursive: true, force: true });
  }
}

it("loads pins with the bundled verifier even in off, but cannot persist required after pins are removed", async () => {
  await withRestartDaemon(async ({ dir, file, url, start }) => {
    const config = JSON.parse(await readFile(file, "utf8"));
    const { origin, coordinate, releasePubkey, imageRepository } = PIN_A;
    // Startup loads only pin identities. The SDK needs no policy or verifier file here.
    const pin = { origin, coordinate, releasePubkey, imageRepository };
    await writeFile(file, JSON.stringify({ ...config, enclava: { mode: "off", pins: [pin] } }));
    expect(await start()).toMatchObject({ mode: "off", pinned: [origin] });
    expect(JSON.parse(await readFile(file, "utf8")).enclava).toEqual({ mode: "off", pins: [pin] });
    // Removing only pins may leave a custom override behind, which makes the
    // edited section itself invalid. Neither edit may be overwritten.
    for (const enclava of [{ mode: "off" }, { mode: "off", verifier: {} }]) {
      const edited = JSON.stringify({ ...config, enclava });
      await writeFile(file, edited);
      const refused = await fetch(url, {
        method: "POST", headers: { "content-type": "application/json" }, body: '{"mode":"required","force":true}',
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error_type: "tee_requires_trust" });
      expect(await readFile(file, "utf8")).toBe(edited);
      expect(await (await fetch(url)).json()).toMatchObject({ output: { mode: "off", pinned: [origin] } });
    }
  });
}, 15_000);

it("refuses required when config.json names trust this daemon did not load", async () => {
  await withRestartDaemon(async ({ dir, file, url, start }) => {
    const base = JSON.parse(await readFile(file, "utf8"));
    const { origin, coordinate, releasePubkey, imageRepository } = PIN_A;
    const pin = { origin, coordinate, releasePubkey, imageRepository };
    await writeFile(file, JSON.stringify({ ...base, enclava: { mode: "off", pins: [pin] } }));
    expect(await start()).toMatchObject({ mode: "off", pinned: [origin] });

    // Each edit is valid on its own, so only the startup comparison can catch
    // it. --force must not bypass the check: it governs identity evidence, not
    // whether this process built a transport for the trust being persisted.
    for (const enclava of [
      { mode: "off", pins: [{ ...pin, releasePubkey: "bb".repeat(32) }] },
      { mode: "off", pins: [{ ...pin, origin: "https://changed.example" }] },
      {
        mode: "off",
        pins: [pin],
        verifier: { jsPath: join(dir, "v.js"), jsSha256: "a".repeat(64), wasmPath: join(dir, "v.wasm"), wasmSha256: "b".repeat(64) },
      },
    ]) {
      const edited = JSON.stringify({ ...base, enclava });
      await writeFile(file, edited);
      const refused = await fetch(url, {
        method: "POST", headers: { "content-type": "application/json" }, body: '{"mode":"required","force":true}',
      });
      expect(refused.status).toBe(409);
      const body = (await refused.json()) as { error: string };
      expect(body).toMatchObject({ error_type: "tee_requires_restart" });
      expect(body.error).toContain("Restart the daemon");
      expect(await readFile(file, "utf8")).toBe(edited);
      expect(await (await fetch(url)).json()).toMatchObject({ output: { mode: "off", pinned: [origin] } });
    }
  });
}, 20_000);

it("persists a trustless mode through an actual daemon restart", async () => {
  await withRestartDaemon(async ({ file, url, start }) => {
    expect((await start()).mode).toBe("off");
    const switched = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"mode":"exclude"}',
    });
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({ output: { mode: "exclude", warning: "no pins configured; nothing to exclude" } });
    expect(JSON.parse(await readFile(file, "utf8")).enclava.mode).toBe("exclude");
    expect((await start()).mode).toBe("exclude");
    const auto = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"mode":"auto"}',
    });
    expect(auto.status).toBe(200);
    expect(await auto.json()).toMatchObject({ output: { mode: "auto", warning: "no pins configured; attestation is inactive" } });
    expect((await start()).mode).toBe("auto");
  });
}, 15_000);
