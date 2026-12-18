import { decode } from "light-bolt11-decoder";

export interface MintBalance {
  mintUrl: string;
  balance: number;
}

/**
 * Decode the amount carried by a BOLT-11 invoice into whole sats.
 *
 * Returns undefined for amountless invoices and anything that is not a
 * decodable BOLT-11 string, so callers can fall back to the daemon's own
 * handling instead of guessing.
 */
export function parseBolt11AmountSats(invoice: string): number | undefined {
  try {
    const decoded = decode(invoice);
    const amountSection = decoded.sections.find(
      (section): section is Extract<typeof section, { name: "amount" }> =>
        section.name === "amount",
    );
    if (!amountSection) return undefined;
    const millisats = Number(amountSection.value);
    if (!Number.isFinite(millisats) || millisats <= 0) return undefined;
    return Math.ceil(millisats / 1000);
  } catch {
    return undefined;
  }
}

/**
 * Mints (other than the excluded ones) whose spendable balance can cover the
 * required amount before fees, highest balance first. Ties are broken by mint URL so the
 * choice is deterministic.
 */
export function findAlternativeMints(
  balances: Record<string, number>,
  excludedMints: Iterable<string>,
  requiredAmount: number,
): MintBalance[] {
  if (!Number.isFinite(requiredAmount) || requiredAmount <= 0) return [];
  const excluded = new Set(excludedMints);
  return Object.entries(balances)
    .filter(
      ([mintUrl, balance]) =>
        !excluded.has(mintUrl) &&
        Number.isFinite(balance) &&
        balance >= requiredAmount,
    )
    .map(([mintUrl, balance]) => ({ mintUrl, balance }))
    .sort((a, b) => {
      if (a.balance !== b.balance) return b.balance - a.balance;
      return a.mintUrl < b.mintUrl ? -1 : a.mintUrl > b.mintUrl ? 1 : 0;
    });
}
