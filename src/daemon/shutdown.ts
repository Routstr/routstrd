/**
 * The daemon's stop, as a drain: `server.close()` lets the running requests
 * finish, and the confidential connections they run on stay open until then.
 * Closing those earlier cuts the request, and the node charges it.
 *
 * - First call: `drainConfidential` closes the connections no request is on
 *   (the node frees their slots now) and arms no more; the rest is closed
 *   once the server has no request left. `stopping()` is true from here on:
 *   the handler refuses new confidential requests on kept-alive sockets.
 * - Second call (a signal after `/stop`, or the other signal): the caller
 *   does not want to wait. Everything is closed and the process exits.
 */
export function createShutdown(deps: {
  server: { close(callback: () => void): unknown };
  drainConfidential: () => void;
  closeConfidential: () => void;
  disposeWallet: () => Promise<void>;
  exit: () => void;
  log?: (message: string) => void;
}): { shutdown: () => void; stopping: () => boolean } {
  let stopping = false;
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    deps.closeConfidential();
    void deps.disposeWallet().catch(() => {}).finally(deps.exit);
  };
  return {
    stopping: () => stopping,
    shutdown: () => {
      if (stopping) {
        deps.log?.("Asked to stop again: not waiting for the running requests.");
        end();
        return;
      }
      stopping = true;
      deps.drainConfidential();
      deps.server.close(end);
    },
  };
}
