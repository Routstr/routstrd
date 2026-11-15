import { finalizeEvent, getPublicKey } from "nostr-tools";
import type { RoutstrdConfig } from "../utils/config";
import { parseSecretKey } from "../utils/nip98";

/**
 * The daemon's own Nostr identity, derived from the configured `nsec`.
 *
 * Discovery policy (`ModelManagerConfig.identityPubkey` / `identitySigner`) is
 * keyed on an explicit pubkey rather than "whoever signed this event", so a
 * node without an identity simply has no local override tier — the advertiser's
 * events stay the only source.
 *
 * Both halves are derived in one place on purpose: the pubkey and the signer
 * must describe the same key, or the SDK will reject every locally-authored
 * event and the override will look applied but never take effect. Deriving them
 * together makes that mismatch unrepresentable.
 */
export interface DaemonIdentity {
  pubkey: string;
  sign: (template: {
    kind: number;
    created_at: number;
    tags: string[][];
    content: string;
  }) => ReturnType<typeof finalizeEvent>;
}

export function resolveDaemonIdentity(
  config: RoutstrdConfig,
): DaemonIdentity | undefined {
  if (!config.nsec) return undefined;
  let secretKey: Uint8Array;
  try {
    secretKey = parseSecretKey(config.nsec);
  } catch {
    // A malformed nsec is reported by the commands that need it (npub, auth);
    // here it only means "no local policy tier", never a boot failure.
    return undefined;
  }
  const pubkey = getPublicKey(secretKey);
  return {
    pubkey,
    sign: (template) => finalizeEvent(template, secretKey),
  };
}
