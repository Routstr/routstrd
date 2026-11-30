# Plan: identity-preferred Nostr configs (routstrd's own events beat external ones)

Status: design draft, rev 2. Supersedes the adapter-overlay approach in rev 1.

## TL;DR

Your instinct is right that the **event store is the right leverage point** — but it does not
work "as-is, for free". Two facts force real SDK changes:

1. **The store read filters by author.** Every discovery query passes
   `authors: [routstrModelsPubkey]` / `[routstrPubkey]` (`ModelManager.ts:656/659/1175/1293/1753/1801/1877`).
   An event from our npub is *not returned at all* — there is nothing to "prefer" yet. So the
   work is **candidate-set widening + ordering**, not a comparator tweak.
2. **Every acceptance predicate is hardcoded to the external pubkey.** e.g.
   `isModelPathWhitelistEvidence` requires `event.pubkey === this.routstrModelsPubkey`
   (`ModelManager.ts:1711-1714`); same for 38423 and 38426. Our event is *rejected*, not ranked.

The encoding (signed event in the store, replaceable address, survives refresh) is exactly right.
The trust gates are what need to change.

---

## 1. What already works in our favour

| Requirement | Status |
| --- | --- |
| Signed events required (`new EventStore({ verifyEvent })`, `ModelManager.ts:249`) | ✅ our event must be **really signed** — see §5, this is the trap |
| Self events survive refresh | ✅ `refreshNostrEvents()` force-fetches `authors: [external]` only, so it never touches ours |
| Self events survive pruning | ✅ `pruneSupersededDiscoveryEvents()` groups by `(kind, pubkey, d)` (`groupByAddress`, `:460-471`) |
| No address collision with the advertiser | ✅ replaceable address includes pubkey; our 38427 `d=model-path-whitelist` is a different address |
| routstrd already holds an identity | ✅ `config.nsec` → `getUserNpub(config)` (`utils/own-npub.ts`, `daemon-client.ts:355`) — today display-only |
| routstrd already has relay + signing deps | ✅ `applesauce-relay`, `nostr-tools` `finalizeEvent` (`daemon/wallet/coco-client.ts:25`) |

So we are filling in one missing identity slot, not building a new subsystem.

## 2. Required SDK changes

### 2.1 Config: an explicit identity key

```ts
// ModelManagerConfig
/** This client's own pubkey. Events authored by it take precedence over
 *  configured authors for the kinds listed in IDENTITY_PRECEDENCE_KINDS. */
identityPubkey?: string;
```

Key it on an **explicitly configured pubkey**, never on "any author that isn't the external one".
A signature can't be forged without the nsec, so this is a safe trust root; a heuristic like
"unknown author wins" would be an impersonation hole.

### 2.2 Verify + accept helper, replacing the hardcoded checks

```ts
private isTrustedAuthor(event: NostrEvent, expected: string): boolean {
  return (event.pubkey === expected || event.pubkey === this.identityPubkey) &&
    this.isNostrEventTrustworthy(event);
}
```

Thread through the three call sites that gate policy content:
`isModelPathWhitelistEvidence` (38427), `isModelIdMappingEvent` (38426), the 38423 curated-list
reader. **Not** 38425 reviews and **not** 38421 announcements — see §3.

### 2.3 Candidate selection: widen the read, never the relay query

`getNostrEvents(filter, ...)` currently does double duty: store read **and** relay fetch with one
filter. Splitting is the important part:

- **Store read** — widen to `authors: [external, ...(identityPubkey ? [identityPubkey] : [])]`.
- **Relay query** — leave at `authors: [external]`. Otherwise we fetch *our own* policy from
  relays, which (a) leaks it and (b) makes our local config depend on relay availability.

Two paths, one stored event set. Add a `filterForRelay` / `filterForStore` split rather than one
widened filter.

### 2.4 Ordering policy — decide this deliberately

Current pick in `fetchModelPathWhitelistPass` (`:1762-1765`) is newest-wins (`created_at` desc,
then id). Options:

| Policy | Behaviour | Verdict |
| --- | --- | --- |
| Newest wins (status quo, widened) | our stale event loses to a fresher external one | **Reject** — makes override flaky, depends on clock |
| Self always wins | once we publish, the advertiser's policy is ignored forever until we delete | **Recommended** — deterministic, matches `providers enable/disable` semantics |
| Per-key self wins | ours shadows per model id, theirs fills the rest | **Recommended** for 38427/38426 — lets you override one model without restating the whole doc |

Implementation: `compare` = `isSelf(a) - isSelf(b)` first, then the existing `created_at`/`id`
tiebreak. Then merge documents per key for 38427/38426 (§3).

### 2.5 Signer, so the SDK owns the write path

```ts
// ModelManagerConfig
/** Signs an event template as identityPubkey. Required to publish local policy. */
identitySigner?: (template: EventTemplate) => NostrEvent;
```

routstrd wires `finalizeEvent(template, parseSecretKey(config.nsec))`. Then the store write stays
inside `ModelManager` (it owns `storeDiscoveryEvent`'s `keepOldVersions` handling for 38427), and
the CLI just calls:

```ts
await modelManager.setLocalModelPathPolicy(models);  // signs, stores, recomputes projection
```

**Alternative** (no signer in the SDK): routstrd constructs the `EventStore` and passes
`eventStore?: EventStore` (already supported, `ModelManagerConfig:153`) so it can `store.add()`
itself. Viable but routstrd then owns store creation **and** the hydration-before-discovery
constraint the comment warns about. Prefer the signer.

## 3. The generalisation: one rule or three?

You said "for all Nostr-based configurations". They do **not** share merge semantics. This is the
most important correction in this plan:

| Kind | Content shape | Correct identity rule |
| --- | --- | --- |
| **38427** model-path whitelist | `{models: {id: {routes, nodes?}}}` | per-model-key shadow: ours wins per key, theirs fills the rest |
| **38426** model-id mappings | `{variant: canonical}` | per-key shadow; a *replaced* map would silently un-canonicalise our cooling/cooldown keys |
| **38423** routstr-21 models | curated array | **union, ours first** — replace would drop every external model. Precedent: `includeProviderUrls` |
| **38425** reviews / disables | per-provider verdicts | **excluded** — already solved by `manuallyEnabledProviders` / `manuallyDisabledProviders`, which the router unions (`adapter.getDisabledProviders()`). Folding this in creates a second, competing local-override mechanism |
| **38421** provider announcements | signed by *each provider's* key | **N/A** — multi-author by construction; there is no "ours vs configured" |

So: one concept ("identity precedence"), three merge rules, and 38425 explicitly out of scope.
Getting this wrong is how the feature grows a second source of truth next to the manual overrides.

## 4. Where routing actually reads it (unchanged from rev 1)

Once the projection lands in `adapter.setModelPathWhitelist`, all three consumers pick it up with no
further work: `ProviderManager.getModelPathWhitelist()` (routing + `warmModelPathCaches`),
`resolveRequestContext` (per-request auto-pin), routstrd `daemon/models.ts:542` (`--paths`).
The routing semantics from rev 1 §0 still hold and are worth re-reading:

- policy present + empty ranking → **degrades to unpinned price routing**, never a hard fail;
- cost always wins the global sort — policy `routes` order is only a within-node tiebreak;
- a whitelisted route only yields a candidate if the node advertises it **and** publishes usable
  `sats_pricing`.

### Agreed scope: none of the three needs an SDK change

These were listed in rev 1 as "would require SDK changes". All three are now **decided: keep current
behaviour**.

| Question | Decision | Consequence |
| --- | --- | --- |
| Strict ordering — *try these in my order* | **Out of scope.** Cost ordering stays. | `policy.routes` order remains a within-node tiebreak only. A local list selects *which* routes are eligible, never their rank. Do not advertise ordering as a feature. |
| Fail-closed on an empty ranking | **Intended behaviour**, not a gap. | Degrading to unpinned price routing is correct; there is nothing to fix and no strict mode to add. |
| Routes without advertised `sats_pricing` | **Out of scope.** Only nodes that advertise sats pricing are used. | The `hasUsableTokenRates` filter at `ProviderManager.ts:1755` stays load-bearing and stays untouched. A route the node prices with something other than sats cannot be pinned, by design. |

Net effect: **the SDK change is limited to author precedence**, which is what shipped. No
`ProviderManager` policy mode, no router fallback change, no advertised-pricing relaxation.

## 5. Traps

1. **`verifyEvent` on every store read.** A hand-written row, or a `finalizeEvent` with the wrong
   key, is silently dropped by `newestTrustworthyPerAddress` (`:486-497`) and looks like
   "my override does nothing". We must sign with the *real* nsec that matches `identityPubkey`.
   Assert at boot that `getPublicKey(secretKey) === identityPubkey`.
2. **Boot path clears it.** `ModelManager`'s constructor nulls the projection when
   `isModelPathWhitelistEvidence(savedEvent)` fails (`:315-329`). Widening that predicate is
   load-bearing for persistence across restarts, not just for the fetch path.
3. **Relay broadcast = privacy leak.** If we ever post our 38427 to `config.relays`, our provider
   preferences become public. Keep the write store-local; make relay *publishing* a separate,
   opt-in action.
4. **Clock skew vs. "self always wins".** Because we win regardless of `created_at`, a
   future-dated external event can no longer shadow us — which is the point, but it also means
   `isFutureDated` no longer protects the external policy from being unmasked. Not a security
   issue, but ordering should be documented.
5. **Empty vs. absent.** An empty policy is an explicit kill switch in the 38427 schema, not a
   cache miss (`core/modelPathWhitelist.ts` header). `reset` must *remove* our entry, never store
   an empty routes array (the parser rejects it anyway).
6. **Mappings drift.** Self events are re-validated against the *current* 38426 mappings on every
   boot. Our stored doc can start failing parse after an external mapping change — surface that as
   a warning, don't silently fall back.

## 6. CLI surface (unchanged intent, event-backed)

```bash
routstrd model-paths show <model>             # which tier applies, and the policy itself
routstrd model-paths set <model> --routes '<json>' [--nodes '<urls>']
routstrd model-paths unpin <model>            # our opt-out: route it on price, not the advertiser's list
routstrd model-paths unset <model>            # drop our entry → the advertiser's policy applies again
routstrd model-paths nostr-sync               # delete our event → configured policy applies again
```

and `routstrd models -m <id> --paths` prints the tier before the candidate table:
`Policy: your identity` / `Policy: unpinned (your identity)` / `Policy: Nostr (configured author)` / `Policy: none`.

`set` replaces only the named model's local policy. The daemon merges the edit
with the local document, never with the advertiser's routes. `unpin` stores an
explicit `{"unpinned": true}` entry, because omitting a model now means "the
advertiser decides"; `unset` removes one entry; `nostr-sync` clears the entire
local document.

## 7. Sequencing

1. ~~SDK: `identityPubkey` + widened predicates + store/relay filter split~~ — done.
2. ~~SDK: ordering policy + per-key merge for 38427/38426, union for 38423~~ — ordering **descoped**
   (cost order stays); per-model document merge for 38427 shipped, with a
   per-model opt-out. 38423/38426 stay non-identity-widened: nothing can write
   a local version of them, so precedence there would be unreachable at best.
3. ~~SDK: `identitySigner` + local write~~ — done (`setModelPathWhitelistFromIdentity`).
4. ~~routstrd: CLI + policy-source line in `--paths`~~ — done.
5. 38423 has no CLI surface yet; leave until the 38427 path proves itself.

---

## 8. Implementation status

Built in two worktrees (both under `.worktrees/`, already gitignored):

| Repo | Branch | What |
| --- | --- | --- |
| routstr-sdk | `pr/model-path-policy-projection` | `identityPubkey` / `identitySigner`, widened store reads, per-model document merge with `{"unpinned": true}` opt-outs, `setModelPathWhitelistFromIdentity({ merge, remove })`, `getLocalModelPathDocument`, `getModelPathPolicySource`, `publishModelPathWhitelist`. Full unit suite green. |
| routstrd | `feat/identity-model-paths` | `daemon/identity.ts`, `model-paths show|set|unpin|unset|nostr-sync`, `GET|POST|PATCH /model-paths/policy`, policy-source line in `models --paths`. Full suite green. |

### Deviations from the plan above

- **Signer lives in the SDK** (§2.5 choice): routstrd passes `finalizeEvent`
  over the parsed `nsec`. The SDK keeps ownership of the store write, so the
  `keepOldVersions` handling for 38427 stays in one place.
- **Precedence is per model, not per document** (§3): our entry for a model is
  used whole, the advertiser's fills the models we do not name. `routes` do not
  merge across tiers.
- **Opting out is its own entry.** With per-model merge, an omitted model means
  "the advertiser decides", so "route this model on price" has to be spelled
  `{"unpinned": true}`. The opt-out shadows the advertiser's entry and is
  dropped from the effective whitelist, so routing sees no policy for it; the
  SDK reports the tier as `unpinned`, distinct from `none`.
- **Published only on request**: `setModelPathWhitelistFromIdentity` never
  broadcasts (`publishModelPathWhitelist` is separate). A routing preference is
  not public information.
- **Clearing removes the adapter's persisted event too.** Removing only the
  store row let the next pass re-add it from `getModelPathWhitelistEvent()`,
  which silently undid a clear. Caught by test.

### Known gaps

- **38423/38426 are not identity-widened**, so §3's "union, ours first" for the
  curated list is not implemented. Nothing can write a local version of either
  kind, and identity precedence outranks newness, so a hand-written local event
  would pin the table against every later advertiser update. Both land with
  writers in a separate change.
- **`publishModelPathWhitelist` refuses when no local document exists**, but a
  node that only wants to publish its identity's *existing* external policy has
  no path. Opt-in publishing is otherwise unexercised.
- **This branch needs an SDK release that is not cut yet.** The daemon pins
  `@routstr/sdk@0.5.2`; the per-model merge, opt-out and provenance APIs are on
  `pr/model-path-policy-projection`. Bump `package.json` and the lockfile in the
  same change, then re-run the suites and add the real-`ModelManager` test.
- ~~routstrd pins `@routstr/sdk@0.5.1`~~ — **resolved**: rebased onto `main`,
  which pins `@routstr/sdk@0.5.2`; the identity APIs ship in that release.
- **The two model-service functions must reach the HTTP handler.**
  `createModelService` gained `getModelPathPolicySource` / `setLocalModelPaths`,
  but an earlier revision wired neither into `createDaemonRequestHandler`, so
  `model-paths show|set|nostr-sync` answered 501 against a real daemon while all
  handler tests passed on injected fakes. Both are threaded through
  `src/daemon/index.ts` now; the gap is noted because a service-only unit test
  cannot catch it.
- **`bun test` needs `--timeout 30000`** for the wallet suite: the mint-fetch
  tests exceed the 5s default against a real network. Pre-existing, unrelated
  to this change.
- **`routstrd/src/cli.ts` `models --paths` policy line** swallows the
  `/model-paths/policy` error, so an older daemon prints candidates with no
  source line rather than failing. Deliberate (backward compatible), but it
  means a silent fallback if the route ever regresses.
