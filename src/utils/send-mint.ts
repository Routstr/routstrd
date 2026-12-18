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
 * Match complete wallet refusals only. A pending/unknown outcome can quote an
 * earlier insufficiency error and must never trigger another payment.
 *
 * Each pattern mirrors an exact message produced by the daemon or its wallet
 * libraries:
 * - `ProofValidationError("Not enough proofs to send")` / `"Not enough proofs"`
 * - `InsufficientBalanceError`: `Insufficient balance: need N sats, have M sats
 *   available.[ Largest mint balance: N sats from <url>]`
 * - cashu-ts: `Not enough funds available to send` / `... for swap`
 * - coco-core melt quote: `Insufficient proofs to pay melt quote[ after fees]`
 * - offline send: `Offline send cannot cover N sats without a swap (M sats
 *   available in P proofs)`
 */
export function isInsufficientSendError(message: string): boolean {
  return [
    /^not enough proofs(?: to send)?$/i,
    /^insufficient balance(?:[.:] need \d+ sats(?:, have \d+ sats available)?(?:\.\s+largest mint balance: \d+ sats from \S+)?\.?)?$/i,
    /^not enough funds available (?:to send|for swap)$/i,
    /^insufficient proofs to pay melt quote(?: after fees)?$/i,
    /^offline send cannot cover \d+ sats without a swap \(\d+ sats available in \d+ proofs\)$/i,
  ].some((pattern) => pattern.test(message.trim()));
}

/**
 * Normalize a mint URL for comparison the same way coco does: lowercase host,
 * no default port, no redundant path segments, no trailing slash (except the
 * root path, which is dropped).
 */
function normalizeMintKey(mintUrl: string): string {
  const trimmed = mintUrl.trim();
  try {
    const url = new URL(trimmed);
    if (
      (url.protocol === "https:" && url.port === "443") ||
      (url.protocol === "http:" && url.port === "80")
    ) {
      url.port = "";
    }
    let normalized = `${url.protocol}//${url.host}${url.pathname}`;
    if (normalized.endsWith("/") && url.pathname !== "/") {
      normalized = normalized.slice(0, -1);
    } else if (url.pathname === "/") {
      normalized = `${url.protocol}//${url.host}`;
    }
    return normalized;
  } catch {
    return trimmed;
  }
}

/**
 * Mints (other than the excluded ones) whose spendable balance can cover the
 * required amount before fees, highest balance first. Ties are broken by mint
 * URL so the choice is deterministic.
 *
 * When `requiredAmount` is undefined (e.g. an amountless BOLT-11 invoice), any
 * mint with a positive balance is a candidate so a post-failure retry still
 * has options. Excluded mint URLs are compared after normalization so a
 * differently-spelled default mint is never offered as its own alternative.
 */
export function findAlternativeMints(
  balances: Record<string, number>,
  excludedMints: Iterable<string>,
  requiredAmount?: number,
): MintBalance[] {
  if (
    requiredAmount !== undefined &&
    (!Number.isFinite(requiredAmount) || requiredAmount <= 0)
  ) {
    return [];
  }
  const excluded = new Set(
    Array.from(excludedMints, (mintUrl) => normalizeMintKey(mintUrl)),
  );
  const candidates = new Map<string, MintBalance>();
  for (const [mintUrl, balance] of Object.entries(balances)) {
    const key = normalizeMintKey(mintUrl);
    if (excluded.has(key) || !Number.isFinite(balance) || balance <= 0) continue;
    if (requiredAmount !== undefined && balance < requiredAmount) continue;
    const existing = candidates.get(key);
    if (!existing || balance > existing.balance) {
      candidates.set(key, { mintUrl, balance });
    }
  }
  return [...candidates.values()].sort((a, b) => {
    if (a.balance !== b.balance) return b.balance - a.balance;
    return a.mintUrl < b.mintUrl ? -1 : a.mintUrl > b.mintUrl ? 1 : 0;
  });
}
