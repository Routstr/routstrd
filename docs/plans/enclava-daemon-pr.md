# Draft PR notes: daemon Enclava routing policy

- Design §7.1's instruction to delete the 341-line `src/daemon/enclava.ts`
  refers to the superseded branch, not `main`. This branch adds the file from
  scratch; it does not port the superseded implementation.
- Coverage limit: tests exercise priming and its error handling, but the two
  `primeEnclavaOrLog` invocations for startup and scheduled refresh are inside
  `runDaemon`. Deleting either invocation would not currently fail a test.

- Verification uses the packed SDK 0.6.0 artifact from SDK commit `5fe36666`,
  not a symlink or the still-pinned 0.5.2 release. The daemon branch is local
  until SDK 0.6.0 is published: bump the pin, regenerate the lockfile, remove
  the overlay, and run all gates against the published SDK before pushing.
