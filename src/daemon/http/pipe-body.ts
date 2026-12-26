import type { ServerResponse } from "http";

/**
 * Send a web response body through a Node response. Resolves when the response
 * finished, or when its client left or `signal` fired (the body is then
 * cancelled); rejects with the body's own error, or the response's. Nothing is
 * written before the body's first chunk, so a body that fails at once can
 * still be answered with an error status.
 *
 * Read by hand, not with `Readable.fromWeb`: Bun before 1.4 loses the error of
 * a web stream there (it surfaces as an unhandled rejection), and the client's
 * response stayed open for good when a stream failed after its first byte.
 */
export async function pipeBody(
  body: ReadableStream<Uint8Array>,
  res: ServerResponse,
  signal: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  let stopped = false;
  let failure: { error: unknown } | undefined;
  let wake = () => {};
  const stop = () => {
    if (stopped) return;
    stopped = true;
    void reader.cancel().catch(() => {});
    wake();
  };
  const onError = (error: unknown) => {
    failure ??= { error };
    stop();
  };
  const onWake = () => wake();
  // Until `ready` holds, or the response is over.
  const until = async (ready: () => boolean) => {
    while (!stopped && !ready()) await new Promise<void>((resolve) => (wake = resolve));
  };

  let finished = false;
  const onFinish = () => {
    finished = true;
    wake();
  };
  res.on("drain", onWake);
  res.once("finish", onFinish);
  res.once("close", stop);
  res.once("error", onError);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted || res.destroyed) stop();
  try {
    while (!stopped) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        // An error that only follows from the cancel above is nobody's.
        if (stopped) break;
        throw error;
      }
      if (stopped) break;
      if (chunk.done) {
        res.end();
        await until(() => finished);
        break;
      }
      if (chunk.value.length && !res.write(chunk.value)) await until(() => !res.writableNeedDrain);
    }
    if (failure) throw failure.error;
  } finally {
    res.off("drain", onWake);
    res.off("finish", onFinish);
    res.off("close", stop);
    // The error listener stays: a late socket error must not go unheard.
    signal.removeEventListener("abort", stop);
  }
}
