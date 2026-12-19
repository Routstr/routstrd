import { describe, expect, test } from "bun:test";
import { startDaemon } from "./start-daemon";

describe("startDaemon logging", () => {
  test("routes startup chatter through the supplied logger, never stdout", async () => {
    // A healthy daemon already on the port makes startDaemon return early with
    // its "already running" line — the same path auto-start emits through log.
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ status: "ok" }),
    });
    const messages: string[] = [];
    const loggedToStdout: unknown[][] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      loggedToStdout.push(args);
    };
    try {
      await startDaemon({
        port: new URL(server.url).port,
        log: (message) => messages.push(message),
      });
    } finally {
      console.log = originalLog;
      server.stop(true);
    }

    expect(messages.join("\n")).toContain("Routstr daemon already running");
    expect(loggedToStdout).toEqual([]);
  });
});
