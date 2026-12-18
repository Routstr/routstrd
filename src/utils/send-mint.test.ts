import { describe, expect, test } from "bun:test";
import {
  findAlternativeMints,
  isInsufficientSendError,
  parseBolt11AmountSats,
} from "./send-mint";

// 20u = 2000 sats (amount section is millisats).
const INVOICE_2000_SATS =
  "lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567";

describe("parseBolt11AmountSats", () => {
  test("decodes the invoice amount in whole sats", () => {
    expect(parseBolt11AmountSats(INVOICE_2000_SATS)).toBe(2000);
  });

  test("leaves amountless invoices to the daemon", () => {
    // Bech32 fixture with a timestamp and placeholder signature, no amount.
    expect(parseBolt11AmountSats(`lnbc1${"q".repeat(111)}lvhfca`)).toBeUndefined();
  });

  test("returns undefined for non-invoices", () => {
    expect(parseBolt11AmountSats("not-an-invoice")).toBeUndefined();
    expect(parseBolt11AmountSats("")).toBeUndefined();
  });
});

describe("findAlternativeMints", () => {
  test("keeps only non-excluded mints that can cover the amount, highest first", () => {
    const balances = {
      "https://default.example": 100,
      "https://small.example": 499,
      "https://tie-b.example": 1000,
      "https://big.example": 5000,
      "https://tie-a.example": 1000,
    };

    expect(
      findAlternativeMints(balances, ["https://default.example"], 500),
    ).toEqual([
      { mintUrl: "https://big.example", balance: 5000 },
      { mintUrl: "https://tie-a.example", balance: 1000 },
      { mintUrl: "https://tie-b.example", balance: 1000 },
    ]);
  });

  test("returns no alternatives when nothing can cover the amount", () => {
    expect(
      findAlternativeMints({ "https://alt.example": 99 }, [], 100),
    ).toEqual([]);
    expect(
      findAlternativeMints({ "https://alt.example": 1000 }, [], 0),
    ).toEqual([]);
  });

  test("treats any funded mint as a candidate when the amount is unknown", () => {
    expect(
      findAlternativeMints(
        {
          "https://default.example": 100,
          "https://empty.example": 0,
          "https://alt.example": 250,
        },
        ["https://default.example"],
      ),
    ).toEqual([{ mintUrl: "https://alt.example", balance: 250 }]);
  });

  test("excludes a default mint spelled with a trailing slash or default port", () => {
    expect(
      findAlternativeMints(
        {
          "https://default.example": 5000,
          "https://alt.example": 5000,
        },
        ["HTTPS://default.example:443/"],
        100,
      ),
    ).toEqual([{ mintUrl: "https://alt.example", balance: 5000 }]);
  });
});

describe("isInsufficientSendError", () => {
  for (const message of [
    // ProofValidationError from @cashu/coco-core
    "Not enough proofs to send",
    "Not enough proofs",
    // InsufficientBalanceError from @routstr/sdk (with and without suffix)
    "Insufficient balance: need 2000 sats, have 0 sats available. ",
    "Insufficient balance: need 2000 sats, have 0 sats available. Largest mint balance: 5000 sats from https://alt.example",
    "Insufficient balance",
    // cashu-ts
    "Not enough funds available to send",
    "Not enough funds available for swap",
    // coco-core melt quote
    "Insufficient proofs to pay melt quote",
    "Insufficient proofs to pay melt quote after fees",
    // offline send
    "Offline send cannot cover 500 sats without a swap (300 sats available in 2 proofs)",
  ]) {
    test(`matches ${message}`, () => {
      expect(isInsufficientSendError(message)).toBe(true);
    });
  }

  for (const message of [
    "Payment pending: Not enough proofs to send",
    "Insufficient balance; payment outcome unknown",
    "Daemon request timed out after 30s; any payment outcome is unknown — check before retrying",
    "Connection lost; operation outcome is unknown — check its status before retrying",
    "Insufficient proofs to pay melt quote: quote expired",
    "Not enough proofs to send (retry later)",
    "",
  ]) {
    test(`rejects ${JSON.stringify(message)}`, () => {
      expect(isInsufficientSendError(message)).toBe(false);
    });
  }
});
