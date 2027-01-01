import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server, type ServerResponse } from "http";
import { connect, type AddressInfo } from "net";
import { pipeBody } from "./pipe-body";

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections?.();
  server?.close();
});

const bytes = (text: string) => new TextEncoder().encode(text);

/** A server that answers with `body`; `outcome` is how `pipeBody` ended. */
async function serve(body: ReadableStream<Uint8Array>, abort = new AbortController()) {
  let end!: (outcome: string) => void;
  const outcome = new Promise<string>((resolve) => (end = resolve));
  server = createServer((req, res: ServerResponse) => {
    // As the daemon does: Bun before 1.4 reports a client that left on the request only.
    req.once("aborted", () => abort.abort());
    pipeBody(body, res, abort.signal).then(
      () => end("resolved"),
      (error: Error) => {
        end(`rejected: ${error.message}, headers sent: ${res.headersSent}`);
        res.destroy();
      },
    );
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, outcome };
}

/** What a client gets: the text, or that its connection broke. */
async function read(url: string): Promise<string> {
  try {
    return await (await fetch(url, { signal: AbortSignal.timeout(3000) })).text();
  } catch (error) {
    return (error as Error).name === "TimeoutError" ? "left open" : "broken";
  }
}

describe("pipeBody", () => {
  test("sends a body larger than the socket's buffers whole", async () => {
    const part = bytes("0123456789abcdef".repeat(8192));
    let left = 40;
    const { url, outcome } = await serve(
      new ReadableStream({
        pull(c) {
          if (left-- > 0) c.enqueue(part);
          else c.close();
        },
      }),
    );
    expect((await read(url)).length).toBe(40 * part.length);
    expect(await outcome).toBe("resolved");
  });

  test("a stream aborted after its first byte breaks the response, which never stays open", async () => {
    // As the SDK ends a confidential answer whose session was lost.
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    // Written once the server took the chunk: an abort drops one still queued.
    void writer
      .write(bytes("data: 1\n\n"))
      .then(() => new Promise((resolve) => setTimeout(resolve, 50)))
      .then(() => writer.abort(new Error("the session was lost")))
      .catch(() => {});
    const { url, outcome } = await serve(readable);
    expect(await read(url)).toBe("broken");
    expect(await outcome).toBe("rejected: the session was lost, headers sent: true");
  });

  test("a body that fails at once leaves the response unsent", async () => {
    const { url, outcome } = await serve(
      new ReadableStream({
        pull(c) {
          c.error(new Error("reset"));
        },
      }),
    );
    expect(await read(url)).toBe("broken");
    expect(await outcome).toBe("rejected: reset, headers sent: false");
  });

  test("a client that leaves cancels the body", async () => {
    let cancelled!: () => void;
    const cancel = new Promise<void>((resolve) => (cancelled = resolve));
    const { url, outcome } = await serve(
      new ReadableStream({
        start(c) {
          c.enqueue(bytes("first"));
        },
        cancel: () => cancelled(),
      }),
    );
    const { hostname, port } = new URL(url);
    const socket = connect(Number(port), hostname);
    socket.write("GET / HTTP/1.1\r\nHost: x\r\n\r\n");
    await new Promise((resolve) => socket.once("data", resolve));
    socket.destroy();
    await cancel;
    expect(await outcome).toBe("resolved");
  });

  test("the request's abort cancels the body", async () => {
    const abort = new AbortController();
    let cancelled = false;
    const { url, outcome } = await serve(
      new ReadableStream({
        start(c) {
          c.enqueue(bytes("first"));
        },
        cancel() {
          cancelled = true;
        },
      }),
      abort,
    );
    const got = read(url);
    setTimeout(() => abort.abort(), 100);
    expect(await outcome).toBe("resolved");
    expect(cancelled).toBe(true);
    server?.closeAllConnections?.();
    await got;
  });
});
