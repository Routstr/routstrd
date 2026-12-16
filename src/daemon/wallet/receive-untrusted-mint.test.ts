/**
 * Receiving a Cashu token whose mint the wallet does not trust yet.
 *
 * A provider refund or a parked receive token can name a mint the daemon has
 * never seen. The receive path trusts that mint on first sight (fetching its
 * info and keysets) and then completes the receive normally.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Amount, getEncodedToken } from "@cashu/cashu-ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCocoClient,
  DEFAULT_TRUSTED_MINT_URLS,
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

async function bootWallet() {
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

function tokenFrom(mint: FakeMint, amount = 8): string {
  return getEncodedToken({
    mint: mint.url,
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

      await expect(client.receiveCashu(token)).rejects.toThrow(/fetch/i);

      // The failed fetch must not leave the mint trusted, and the token must
      // remain receiveable rather than being permanently reserved.
      expect(await client.listMints()).not.toContain(unreachable);
    } finally {
      await client.dispose?.();
    }
  });
});
