import type { StorageAdapter } from "@routstr/sdk/bun";

type TopUpLedger = Partial<Pick<StorageAdapter,
  | "getXcashuTokensForBaseUrl"
  | "getXcashuTokens"
  | "getLightningInvoicesForBaseUrl"
  | "getLightningInvoices"
>>;

const normalizeBaseUrl = (baseUrl: string) =>
  baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;

/**
 * Whether this provider key is being funded or still owes a top-up payout.
 * Removing the key while either is true can let a later settlement credit a
 * deleted key. Only the SDK clears these records once it has settled them.
 */
export function hasPendingTopUp(storage: TopUpLedger, baseUrl: string): boolean {
  const normalized = normalizeBaseUrl(baseUrl);
  const tokens = storage.getXcashuTokensForBaseUrl?.(baseUrl)
    ?? Object.entries(storage.getXcashuTokens?.() ?? {})
      .filter(([key]) => normalizeBaseUrl(key) === normalized)
      .flatMap(([, entries]) => entries);
  if (tokens.some((entry) =>
    entry.topUpState === "pending" ||
    entry.topUpState === "settled_cleanup_pending" ||
    entry.topUpPending === true
  )) {
    return true;
  }
  const invoices = storage.getLightningInvoicesForBaseUrl?.(baseUrl)
    ?? Object.entries(storage.getLightningInvoices?.() ?? {})
      .filter(([key]) => normalizeBaseUrl(key) === normalized)
      .flatMap(([, entries]) => entries);
  const now = Date.now();
  return invoices.some((entry) =>
    entry.purpose === "topup" &&
    (entry.paymentPendingAt !== undefined || entry.expiresAt * 1000 > now)
  );
}
