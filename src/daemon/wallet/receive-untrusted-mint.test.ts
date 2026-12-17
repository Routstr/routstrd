/**
 * Receiving a Cashu token whose mint the wallet does not trust yet.
 *
 * A provider refund or a parked receive token can name a mint the daemon has
 * never seen. The receive path trusts that mint on first sight (fetching its
 * info and keysets) and then completes the receive normally.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Amount, getEncodedToken } from "@cashu/cashu-ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCocoClient,
  DEFAULT_TRUSTED_MINT_URLS,
  isAutoTrustableMintUrl,
} from "./coco-client";
import { FakeMint } from "./testing/fake-mint";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const tempDirs: string[] = [];
const mints: FakeMint[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "routstrd-receive-mint-test-"));
  tempDirs.push(dir);
  return dir;
}

function startFakeMint(): FakeMint {
  const mint = new FakeMint();
  mint.start();
  mints.push(mint);
  return mint;
}

async function bootWallet(options: { allowLoopbackMintAutoTrust?: boolean } = {}) {
  const walletDir = join(makeTempDir(), "wallet");
  mkdirSync(walletDir, { recursive: true });
  writeFileSync(
    join(walletDir, "config.json"),
    JSON.stringify({
      version: 1,
      mnemonic: MNEMONIC,
      encrypted: false,
      defaultMintUrl: DEFAULT_TRUSTED_MINT_URLS[0]!,
    }),
  );
  const client = await createCocoClient({
    walletDir,
    legacySocketPath: join(walletDir, "legacy-cocod.sock"),
    legacyPidPath: join(walletDir, "legacy-cocod.pid"),
    enableNpc: false,
    // The fake mint listens on 127.0.0.1; the daemon never sets this.
    allowLoopbackMintAutoTrust: options.allowLoopbackMintAutoTrust ?? true,
  });
  return { client, walletDir };
}

async function waitForWalletUnlocked(
  client: Awaited<ReturnType<typeof createCocoClient>>,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const status = await client.getStatus();
    if (status === "UNLOCKED") return;
    if (status === "ERROR") throw new Error("Wallet recovery failed");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for wallet recovery to complete");
}

function tokenFrom(mint: FakeMint, amount = 8, mintUrl = mint.url): string {
  return getEncodedToken({
    mint: mintUrl,
    unit: "sat",
    proofs: [
      {
        id: mint.keysetId,
        amount: Amount.from(amount),
        secret: "receive-untrusted-mint-secret",
        C: `02${"11".repeat(32)}`,
      },
    ],
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const mint of mints.splice(0)) mint.stop();
});

describe("receiving a token from an untrusted mint", () => {
  it("trusts the mint named by the token, then receives it", async () => {
    const mint = startFakeMint();
    const { client } = await bootWallet();
    try {
      await waitForWalletUnlocked(client);
      // Guard the premise: the fake mint is not one of the shipped seeds.
      expect(await client.listMints()).not.toContain(mint.url);

      const token = tokenFrom(mint, 8);
      expect(await client.receiveCashu(token)).toBe("Token received successfully");

      expect(await client.listMints()).toContain(mint.url);
      expect(await client.getBalances()).toEqual({ [mint.url]: 8 });
      expect(mint.swaps).toHaveLength(1);
      // The default mint is untouched by a newly trusted mint.
      expect(await client.getDefaultMint()).toBe(DEFAULT_TRUSTED_MINT_URLS[0]!);

      // A second receive of the same token stays deduped, not re-swapped.
      expect(await client.receiveCashu(token)).toBe(
        "Token already received successfully",
      );
      expect(mint.swaps).toHaveLength(1);
    } finally {
      await client.dispose?.();
    }
  });

  it("does not refetch the mint info when the mint is already trusted", async () => {
    const mint = startFakeMint();
    const { client } = await bootWallet();
    try {
      await waitForWalletUnlocked(client);
      await client.addMint(mint.url);
      const infoRequestsAfterAdd = mint.infoRequests;

      const token = tokenFrom(mint, 8);
      expect(await client.receiveCashu(token)).toBe("Token received successfully");
      expect(mint.infoRequests).toBe(infoRequestsAfterAdd);
      expect(mint.swaps).toHaveLength(1);
    } finally {
      await client.dispose?.();
    }
  });

  it("rejects without trusting when the mint cannot be fetched", async () => {
    const { client } = await bootWallet();
    try {
      await waitForWalletUnlocked(client);
      const unreachable = "http://127.0.0.1:1";
      const token = getEncodedToken({
        mint: unreachable,
        unit: "sat",
        proofs: [
          {
            id: "009a1f293253e41e",
            amount: Amount.from(8),
            secret: "unreachable-mint-secret",
            C: `02${"22".repeat(32)}`,
          },
        ],
      });

      // The message must carry the exact substring callers classify as
      // retryable (routstr-sdk checks `includes("Failed to fetch mint")`).
      await expect(client.receiveCashu(token)).rejects.toThrow(/Failed to fetch mint/);

      // The failed fetch must not leave the mint trusted, and the token must
      // remain receivable: a retry must fail on the fetch again, not on a
      // stuck reservation.
      expect(await client.listMints()).not.toContain(unreachable);
      await expect(client.receiveCashu(token)).rejects.toThrow(/Failed to fetch mint/);
    } finally {
      await client.dispose?.();
    }
  });

  it("refuses local and private mint URLs for auto-trust", async () => {
    // Public http(s) URLs stay auto-trustable; only local/private hosts are
    // refused. Loopback is permitted solely behind the test/dev hook.
    expect(isAutoTrustableMintUrl("http://mint.example.com")).toBe(true);
    expect(isAutoTrustableMintUrl("https://mint.example.com/Bitcoin")).toBe(true);
    expect(isAutoTrustableMintUrl("https://127.0.0.1:3338")).toBe(false);
    expect(isAutoTrustableMintUrl("http://localhost:3338")).toBe(false);
    expect(
      isAutoTrustableMintUrl("http://127.0.0.1:3338", { allowLoopback: true }),
    ).toBe(true);
    expect(
      isAutoTrustableMintUrl("https://192.168.1.50", { allowLoopback: true }),
    ).toBe(false);
    expect(isAutoTrustableMintUrl("http://10.0.0.5:3338")).toBe(false);
    expect(isAutoTrustableMintUrl("http://169.254.169.254")).toBe(false);
    expect(isAutoTrustableMintUrl("http://[fe80::1]:3338")).toBe(false);
    expect(isAutoTrustableMintUrl("http://mint.local:3338")).toBe(false);
    expect(isAutoTrustableMintUrl("http://mint:3338")).toBe(false);
    expect(isAutoTrustableMintUrl("ftp://mint.example")).toBe(false);
    expect(isAutoTrustableMintUrl("https://user:pass@mint.example")).toBe(false);

    const { client } = await bootWallet({ allowLoopbackMintAutoTrust: false });
    try {
      await waitForWalletUnlocked(client);
      for (const mintUrl of [
        "http://192.168.1.50:3338",
        "https://169.254.169.254",
        "http://127.0.0.1:9",
        "ftp://mint.example",
      ]) {
        const token = getEncodedToken({
          mint: mintUrl,
          unit: "sat",
          proofs: [
            {
              id: "009a1f293253e41e",
              amount: Amount.from(8),
              secret: `policy-secret-${mintUrl}`,
              C: `02${"33".repeat(32)}`,
            },
          ],
        });
        await expect(client.receiveCashu(token)).rejects.toThrow(/is not trusted/);
        expect(await client.listMints()).not.toContain(mintUrl);
      }
    } finally {
      await client.dispose?.();
    }
  });

  it("keeps an already-inspected untrusted mint untrusted when its refresh fails", async () => {
    const mint = startFakeMint();
    const mintUrl = mint.url;
    const { client, walletDir } = await bootWallet();
    try {
      await waitForWalletUnlocked(client);
      // getMintInfo persists the mint as untrusted.
      await client.getMintInfo(mintUrl);
      expect(await client.listMints()).not.toContain(mintUrl);

      mint.stop();
      // Age the row past coco's 300s refresh TTL so addMint must fetch.
      const database = new Database(join(walletDir, "coco.db"));
      try {
        database
          .query("UPDATE coco_cashu_mints SET updatedAt = 0 WHERE mintUrl = ?")
          .run(mintUrl);
      } finally {
        database.close();
      }

      const token = tokenFrom(mint, 8, mintUrl);
      await expect(client.receiveCashu(token)).rejects.toThrow(/Failed to fetch mint/);
      expect(await client.listMints()).not.toContain(mintUrl);
    } finally {
      await client.dispose?.();
    }
  });

  it("untrusts a mint it auto-trusted when the token cannot be prepared", async () => {
    const mint = startFakeMint();
    const { client } = await bootWallet();
    try {
      await waitForWalletUnlocked(client);
      const token = getEncodedToken({
        mint: mint.url,
        unit: "sat",
        proofs: [],
      });
      await expect(client.receiveCashu(token)).rejects.toThrow(/no proofs/i);
      expect(await client.listMints()).not.toContain(mint.url);
    } finally {
      await client.dispose?.();
    }
  });

  it("leaves malformed tokens on coco's canonical invalid-token error", async () => {
    const mint = startFakeMint();
    const { client } = await bootWallet();
    try {
      await waitForWalletUnlocked(client);
      await expect(client.receiveCashu("not-a-cashu-token")).rejects.toThrow(
        /Invalid token/,
      );
      expect(await client.listMints()).not.toContain(mint.url);
    } finally {
      await client.dispose?.();
    }
  });
});
