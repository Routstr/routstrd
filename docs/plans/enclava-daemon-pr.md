# Draft PR notes: daemon Enclava routing policy

- Design §7.1's instruction to delete the 341-line `src/daemon/enclava.ts`
  refers to the superseded branch, not `main`. This branch adds the file from
  scratch; it does not port the superseded implementation.
- Coverage limit: tests exercise priming and its error handling, but the two
  `primeEnclavaOrLog` invocations for startup and scheduled refresh are inside
  `runDaemon`. Deleting either invocation would not currently fail a test.

- Earlier daemon tests used a locally packed SDK. Such runs test daemon wiring,
  not production attestation or the published dependency graph. Before release,
  use the SDK that combines the signed v2 image/platform release and node tag, regenerate
  `bun.lock` (`package.json` requests 0.6.0; the lock still resolves 0.5.2),
  remove the overlay, and run the gates with `bun install --frozen-lockfile`.
  See the [README rollout requirements](../../README.md#enclava-tee-routing).
