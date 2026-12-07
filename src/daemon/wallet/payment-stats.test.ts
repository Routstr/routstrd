import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteRepositories } from "@cashu/coco-sqlite-bun";
import { readCashuPaymentStats } from "./payment-stats";

const cuba = "https://mint.cubabitcoin.org";
const minibits = "https://mint.minibits.cash/Bitcoin";

async function fixture() {
  const db = new Database(":memory:");
  await new SqliteRepositories({ database: db }).init();
  return db;
}

test("reports issued sends, credited receives, and confirmed swap fees only", async () => {
  using db = await fixture();
  const send = db.query(`INSERT INTO coco_cashu_send_operations
    (id, mintUrl, state, needsSwap, fee, amount, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 64, 20, 22)`);
  send.run("exact", cuba, "finalized", 0, 0);
  send.run("swap", cuba, "pending", 1, 1);
  send.run("free", minibits, "finalized", 1, 0);
  send.run("quote", cuba, "prepared", 1, 9);
  send.run("failed", cuba, "rolled_back", 1, 9);
  send.run("swap-before-failure", cuba, "rolled_back", 1, 2);
  const receive = db.query(`INSERT INTO coco_cashu_receive_operations
    (id, mintUrl, state, fee, amount, createdAt, updatedAt, inputProofsJson, unit)
    VALUES (?, ?, ?, ?, 64, 20, 22, '[]', ?)`);
  receive.run("received", cuba, "finalized", 3, "sat");
  receive.run("free-receive", minibits, "finalized", 0, "sat");
  receive.run("duplicate", cuba, "rolled_back", 8, "sat");
  receive.run("saved-before-finalize", cuba, "executing", 1, "sat");
  receive.run("other-unit", cuba, "finalized", 7, "usd");
  const proof = db.query(`INSERT INTO coco_cashu_proofs
    (mintUrl, id, amount, secret, C, state, createdAt, createdByOperationId)
    VALUES (?, 'keyset', 64, ?, 'C', 'spent', 22, ?)`);
  proof.run(cuba, "output1", "swap-before-failure");
  proof.run(cuba, "output2", "swap-before-failure"); // charge once, not per output
  proof.run(cuba, "output3", "saved-before-finalize");
  proof.run(minibits, "other-mint-output", "failed");

  expect(readCashuPaymentStats(db, 20_000, 22_000)).toEqual({
    sends: 3, receives: 2, swappedSends: 2, sendSwapFees: 3, receiveSwapFees: 4,
    firstRecordedAt: 20_000,
  });
  expect(readCashuPaymentStats(db, 20_001, 22_000).sends).toBe(0);
  expect(readCashuPaymentStats(db, undefined, 19_999).receives).toBe(0);
  expect(readCashuPaymentStats(db, undefined, 20_000).sends).toBe(3);
});

test("an empty store reports zero activity with no recorded start", async () => {
  using db = await fixture();
  expect(readCashuPaymentStats(db, undefined, 22_000)).toEqual({
    sends: 0, receives: 0, swappedSends: 0, sendSwapFees: 0, receiveSwapFees: 0,
    firstRecordedAt: null,
  });
});
