import { describe, expect, test } from "bun:test";
import { startDaemon } from "./start-daemon";
import { autoStartDaemon } from "./utils/daemon-client";

describe("startDaemon logging", () => {
  test("keeps stdout for the explicit start path", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ status: "ok" }),
    });
    const loggedToStdout: unknown[][] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      loggedToStdout.push(args);
    };
    try {
      await startDaemon({ port: new URL(server.url).port });
    } finally {
      console.log = originalLog;
      server.stop(true);
    }

    expect(loggedToStdout.flat().join("\n")).toContain("Routstr daemon already running");
  });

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

describe("autoStartDaemon logging", () => {
  test("sends auto-start progress to stderr and leaves stdout untouched", async () => {
    const loggedToStdout: unknown[][] = [];
    const loggedToStderr: unknown[][] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => {
      loggedToStdout.push(args);
    };
    console.error = (...args: unknown[]) => {
      loggedToStderr.push(args);
    };
    try {
      await autoStartDaemon(async ({ log }) => {
        log?.("Routstr daemon started (PID: 1, 0s).");
      });
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }

    const stderr = loggedToStderr.flat().join("\n");
    expect(stderr).toContain("Starting daemon...");
    expect(stderr).toContain("Routstr daemon started");
    expect(loggedToStdout).toEqual([]);
  });
});
