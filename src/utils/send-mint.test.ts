import { describe, expect, test } from "bun:test";
import { findAlternativeMints, parseBolt11AmountSats } from "./send-mint";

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
});
