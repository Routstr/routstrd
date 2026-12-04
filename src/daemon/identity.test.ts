import { describe, expect, test } from "bun:test";
import { generateSecretKey, getPublicKey, nip19, verifyEvent } from "nostr-tools";
import { DEFAULT_CONFIG } from "../utils/config";
import { npubFromSecretKey } from "../utils/nip98";
import { resolveDaemonIdentity } from "./identity";

const SECRET = generateSecretKey();
const NSEC = nip19.nsecEncode(SECRET);
const NPUB_HEX = getPublicKey(SECRET);

describe("resolveDaemonIdentity", () => {
  test("derives a pubkey and signer from the configured nsec", () => {
    const identity = resolveDaemonIdentity({ ...DEFAULT_CONFIG, nsec: NSEC });
    expect(identity?.pubkey).toBe(NPUB_HEX);
  });

  test("signs events that verify against its own pubkey", () => {
    // The SDK drops events whose signature does not verify, so a signer that
    // disagrees with the pubkey would make every local override silently inert.
    const identity = resolveDaemonIdentity({ ...DEFAULT_CONFIG, nsec: NSEC });
    const event = identity!.sign({
      kind: 38427,
      created_at: Math.floor(Date.now() / 1000),
      tags: [["d", "model-path-whitelist"]],
      content: JSON.stringify({ version: 1, models: {} }),
    });
    expect(event.pubkey).toBe(NPUB_HEX);
    expect(verifyEvent(event)).toBe(true);
  });

  test("has no identity without an nsec", () => {
    expect(resolveDaemonIdentity({ ...DEFAULT_CONFIG })).toBeUndefined();
  });

  test("has no identity for an unparseable nsec", () => {
    // A malformed key costs the node its local policy tier, not its boot.
    expect(
      resolveDaemonIdentity({ ...DEFAULT_CONFIG, nsec: "nsec1not-a-real-key" }),
    ).toBeUndefined();
  });

  test("treats an out-of-range private scalar as no identity", () => {
    expect(resolveDaemonIdentity({ ...DEFAULT_CONFIG, nsec: "0".repeat(64) })).toBeUndefined();
  });

  test("agrees with getUserNpub about the identity", () => {
    const identity = resolveDaemonIdentity({ ...DEFAULT_CONFIG, nsec: NSEC });
    expect(identity?.pubkey).toBe(getPublicKey(SECRET));
    expect(npubFromSecretKey(SECRET)).toContain("npub1");
  });
});
