import { describe, expect, it, onTestFinished } from "bun:test";
import { Database } from "bun:sqlite";
import { Amount, getEncodedToken } from "@cashu/cashu-ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCocoClient, DEFAULT_TRUSTED_MINT_URLS, isAutoTrustableMintUrl } from "./coco-client";
import { FakeMint } from "./testing/fake-mint";

async function bootWallet(allowLoopbackMintAutoTrust = true) {
  const walletDir = mkdtempSync(join(tmpdir(), "routstrd-receive-mint-"));
  const mint = new FakeMint();
  mint.start();
  let client: Awaited<ReturnType<typeof createCocoClient>> | undefined;
  onTestFinished(async () => {
    try {
      await client?.dispose?.();
    } finally {
      mint.stop();
      rmSync(walletDir, { recursive: true, force: true });
    }
  });
  writeFileSync(join(walletDir, "config.json"), JSON.stringify({
    version: 1,
    mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    encrypted: false,
    defaultMintUrl: DEFAULT_TRUSTED_MINT_URLS[0],
  }));
  client = await createCocoClient({
    walletDir,
    legacySocketPath: join(walletDir, "legacy-cocod.sock"),
    legacyPidPath: join(walletDir, "legacy-cocod.pid"),
    enableNpc: false,
    allowLoopbackMintAutoTrust,
  });
  const tokenFrom = (url = mint.url) => getEncodedToken({
    mint: url,
    unit: "sat",
    proofs: [{ id: mint.keysetId, amount: Amount.from(8), secret: `secret-${url}`, C: `02${"11".repeat(32)}` }],
  });
  return { client, mint, walletDir, tokenFrom };
}

describe("receiving a token from an untrusted mint", () => {
  it("trusts and credits the mint once without changing the default", async () => {
    const { client, mint, tokenFrom } = await bootWallet();
    expect(await client.listMints()).not.toContain(mint.url);
    const token = tokenFrom();
    expect(await client.receiveCashu(token)).toBe("Token received successfully");
    expect(await client.listMints()).toContain(mint.url);
    expect(await client.getBalances()).toEqual({ [mint.url]: 8 });
    expect(await client.getDefaultMint()).toBe(DEFAULT_TRUSTED_MINT_URLS[0]!);
    expect(mint.swapRequests).toBe(1);
    expect(await client.receiveCashu(token)).toBe("Token already received successfully");
    expect(mint.swapRequests).toBe(1);
  });

  it("does not refetch a manually trusted mint", async () => {
    const { client, mint, tokenFrom } = await bootWallet(false);
    await client.addMint(mint.url);
    const requests = mint.infoRequests;
    expect(await client.receiveCashu(tokenFrom())).toBe("Token received successfully");
    expect(mint.infoRequests).toBe(requests);
    expect(mint.swapRequests).toBe(1);
  });

  it("leaves an unreachable mint untrusted and the token retryable", async () => {
    const { client, tokenFrom } = await bootWallet();
    const url = "http://127.0.0.1:1";
    const token = tokenFrom(url);
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(client.receiveCashu(token)).rejects.toThrow(/Failed to fetch mint/);
      expect(await client.listMints()).not.toContain(url);
    }
  });

  it("permits public HTTP(S) URLs and limits the test override to loopback", () => {
    for (const host of ["mint.example.com", "8.8.8.8", "[2606:4700:4700::1111]"]) {
      expect(isAutoTrustableMintUrl(`http://${host}`)).toBe(true);
      expect(isAutoTrustableMintUrl(`https://${host}/Bitcoin`)).toBe(true);
    }
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      expect(isAutoTrustableMintUrl(`http://${host}:3338`)).toBe(false);
      expect(isAutoTrustableMintUrl(`http://${host}:3338`, { allowLoopback: true })).toBe(true);
    }
    for (const host of ["10.0.0.5", "192.168.1.50", "169.254.169.254", "[fe80::1]",
      "[::ffff:127.0.0.1]", "[fd00::1]", "mint.local", "mint.local.", "mint"]) {
      expect(isAutoTrustableMintUrl(`https://${host}`, { allowLoopback: true })).toBe(false);
    }
    expect(isAutoTrustableMintUrl("ftp://mint.example")).toBe(false);
    expect(isAutoTrustableMintUrl("https://user:pass@mint.example")).toBe(false);
  });

  it("refuses disallowed mint URLs before fetching", async () => {
    const { client, mint, tokenFrom } = await bootWallet(false);
    for (const url of [mint.url, "http://192.168.1.50:3338", "https://169.254.169.254", "ftp://mint.example"]) {
      await expect(client.receiveCashu(tokenFrom(url))).rejects.toThrow(/is not trusted/);
      expect(await client.listMints()).not.toContain(url);
    }
    expect(mint.infoRequests).toBe(0);
  });

  it("keeps an inspected mint untrusted when its refresh fails", async () => {
    const { client, mint, walletDir, tokenFrom } = await bootWallet();
    const url = mint.url;
    await client.getMintInfo(url);
    expect(await client.listMints()).not.toContain(url);
    mint.stop();
    // Age the cached row past coco's 300s refresh TTL.
    const db = new Database(join(walletDir, "coco.db"));
    try {
      db.query("UPDATE coco_cashu_mints SET updatedAt = 0 WHERE mintUrl = ?").run(url);
    } finally {
      db.close();
    }
    await expect(client.receiveCashu(tokenFrom(url))).rejects.toThrow(/Failed to fetch mint/);
    expect(await client.listMints()).not.toContain(url);
  });

  it("rolls back auto-trust when concurrent tokens both fail to prepare", async () => {
    const { client, mint } = await bootWallet();
    const attempts = ["first", "second"].map((memo) => {
      const token = getEncodedToken({ mint: mint.url, unit: "sat", proofs: [], memo });
      return expect(client.receiveCashu(token)).rejects.toThrow(/no proofs/i);
    });
    await Promise.all(attempts);
    expect(await client.listMints()).not.toContain(mint.url);
  });

  it("preserves coco's canonical invalid-token error", async () => {
    const { client, mint } = await bootWallet();
    await expect(client.receiveCashu("not-a-cashu-token")).rejects.toThrow(/Invalid token/);
    expect(await client.listMints()).not.toContain(mint.url);
  });
});
