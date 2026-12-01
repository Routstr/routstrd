import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { releaseArchiveName } from "../src/utils/standalone-update";

const INSTALL_SCRIPT = join(import.meta.dir, "..", "install.sh");
const REPO = "Routstr/routstrd";
const VERSION = "9.9.9";
const PLATFORMS = ["linux", "darwin"] as const;
const ARCHS = ["x64", "arm64"] as const;

const tempDirs: string[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Builds a tar.gz that mimics a real release archive: a single `routstrd` entry. */
function buildArchive(
  dir: string,
  version: string,
  options: { machO?: boolean; interpreter?: string } = {},
): Uint8Array {
  const stage = join(dir, "stage");
  const archivePath = join(dir, "archive.tar.gz");
  writeFileSync(
    join(dir, "routstrd"),
    // A Mach-O-looking payload starts with the magic bytes is_macho_binary
    // inspects. It is never executed: the signature tests pin --platform/--arch,
    // which skips install.sh's version check.
    options.machO
      ? Buffer.concat([
          Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
          Buffer.from(`\n${version}\n`),
        ])
      : // A non-existent interpreter makes exec fail with ENOENT, the same way a
        // glibc binary fails on musl (no /lib/ld-linux-*.so.1).
        `#!${options.interpreter ?? "/bin/sh"}\necho ${version}\n`,
  );
  Bun.spawnSync([
    "sh",
    "-c",
    `mkdir -p ${JSON.stringify(stage)} && cp ${JSON.stringify(join(dir, "routstrd"))} ${JSON.stringify(join(stage, "routstrd"))} && tar -czf ${JSON.stringify(archivePath)} -C ${JSON.stringify(stage)} routstrd`,
  ]);
  return new Uint8Array(readFileSync(archivePath));
}

type FakeReleaseOptions = {
  version?: string;
  asset?: string;
  archive?: Uint8Array;
  checksums?: string;
  omitAsset?: boolean;
  /** Delays the archive response so a test can signal while the download is in flight. */
  assetDelayMs?: number;
};

/**
 * Serves the subset of the GitHub API and release download URLs that install.sh
 * consumes, so the installer can be exercised end to end without network access.
 */
function serveFakeRelease(options: FakeReleaseOptions = {}): string {
  const version = options.version ?? VERSION;
  const asset = options.asset ?? releaseArchiveName(version, "linux", "x64");
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === `/repos/${REPO}/releases/latest`) {
        return Response.json({
          tag_name: `v${version}`,
          assets: [{ name: asset }, { name: "SHA256SUMS" }],
        });
      }
      if (pathname === `/dl/v${version}/SHA256SUMS`) {
        return new Response(options.checksums ?? "");
      }
      if (pathname === `/dl/v${version}/${asset}`) {
        if (options.omitAsset) return new Response("not found", { status: 404 });
        if (options.assetDelayMs) await Bun.sleep(options.assetDelayMs);
        return new Response(options.archive ?? new Uint8Array());
      }
      return new Response("not found", { status: 404 });
    },
  });
  servers.push(server);
  const origin = `http://127.0.0.1:${server.port}`;
  return origin;
}

/**
 * Puts an `ldd` stub first on PATH so install.sh's C-library detection can be
 * driven from the test instead of from the host. `output` may contain real
 * newlines, which the stub reproduces: `ldd --version` prints several lines and
 * install.sh must read only the first.
 */
function stubLdd(dir: string, output: string): string {
  const bin = join(dir, "ldd-stub");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ldd"), `#!/bin/sh\nprintf '%b\\n' ${JSON.stringify(output)}\n`);
  chmodSync(join(bin, "ldd"), 0o755);
  return bin;
}

function runInstaller(args: string[], env: Record<string, string> = {}) {
  return Bun.spawnSync(["sh", INSTALL_SCRIPT, ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

/**
 * The fake release server lives in this process, so tests that download from it
 * must not block the event loop: Bun.spawnSync would deadlock on the request the
 * child makes back into this process. Always await the child instead.
 */
async function runInstallerAsync(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn(["sh", INSTALL_SCRIPT, ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

/**
 * Puts `uname` and `codesign` stubs first on PATH so install.sh's macOS
 * signature repair can be exercised on any host. `report()` returns the
 * codesign invocations the installer made, one per line.
 */
function stubCodesign(
  dir: string,
  options: { alreadyValid?: boolean; signFails?: boolean } = {},
): { bin: string; report: () => string } {
  const bin = join(dir, "stubs");
  mkdirSync(bin, { recursive: true });
  const log = join(dir, "codesign.log");
  const signed = join(dir, "codesign.signed");
  writeFileSync(log, "");

  // Only `uname -s` matters: the tests pass --platform/--arch, so install.sh
  // never consults `uname` for platform or architecture detection.
  const uname = "#!/bin/sh\necho Darwin\n";
  const codesign = [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
    'case "$1" in',
    "  --verify)",
    `    [ -f ${JSON.stringify(signed)} ] && exit 0`,
    options.alreadyValid ? "    exit 0" : "    exit 1",
    "    ;;",
    "  --force)",
    options.signFails
      ? '    echo "simulated failure: not signed at all" >&2 ; exit 1'
      : `    : > ${JSON.stringify(signed)} ; exit 0`,
    "    ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");

  writeFileSync(join(bin, "uname"), uname);
  writeFileSync(join(bin, "codesign"), codesign);
  chmodSync(join(bin, "uname"), 0o755);
  chmodSync(join(bin, "codesign"), 0o755);
  return { bin, report: () => readFileSync(log, "utf8") };
}

describe("install.sh", () => {
  test("is valid POSIX shell", () => {
    const result = Bun.spawnSync(["sh", "-n", INSTALL_SCRIPT], { stderr: "pipe" });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("resolves the same asset names as releaseArchiveName", () => {
    for (const platform of PLATFORMS) {
      for (const arch of ARCHS) {
        const result = runInstaller([
          "--print-asset",
          "--version",
          VERSION,
          "--platform",
          platform,
          "--arch",
          arch,
        ]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout.toString().trim()).toBe(
          releaseArchiveName(VERSION, platform, arch),
        );
      }
    }
  });

  test("resolves the musl archive for Linux when --libc says so", () => {
    for (const arch of ARCHS) {
      const result = runInstaller([
        "--print-asset",
        "--version",
        VERSION,
        "--platform",
        "linux",
        "--arch",
        arch,
        "--libc",
        "musl",
      ]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim()).toBe(
        releaseArchiveName(VERSION, "linux", arch, "musl"),
      );
    }
  });

  test("detects the host C library when --libc is not given", () => {
    const cases = [
      { ldd: "musl libc (x86_64)\nVersion 1.2.5", musl: true },
      { ldd: "ldd (GNU libc) 2.39", musl: false },
    ];
    for (const { ldd, musl } of cases) {
      const dir = tempDir("routstrd-install-libc-");
      const bin = stubLdd(dir, ldd);
      const result = runInstaller(
        ["--print-asset", "--version", VERSION, "--platform", "linux", "--arch", "x64"],
        { PATH: `${bin}:${process.env.PATH}` },
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString().trim()).toBe(
        releaseArchiveName(VERSION, "linux", "x64", musl ? "musl" : "glibc"),
      );
    }
  });

  test("falls back to the loader when ldd prints nothing recognisable", () => {
    // BusyBox ldd prints neither "musl" nor "GNU". No musl loader exists on the
    // CI host, so the fallback must land on glibc rather than guessing musl.
    const dir = tempDir("routstrd-install-libc-busybox-");
    const bin = stubLdd(dir, "BusyBox v1.36.1 multi-call binary.");
    const result = runInstaller(
      ["--print-asset", "--version", VERSION, "--platform", "linux", "--arch", "x64"],
      { PATH: `${bin}:${process.env.PATH}` },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe(
      releaseArchiveName(VERSION, "linux", "x64", "glibc"),
    );
  });

  test("rejects --libc for macOS and unknown libcs", () => {
    const darwin = runInstaller([
      "--print-asset",
      "--version",
      VERSION,
      "--platform",
      "darwin",
      "--arch",
      "arm64",
      "--libc",
      "musl",
    ]);
    expect(darwin.exitCode).not.toBe(0);
    expect(darwin.stderr.toString()).toContain("Linux releases only");

    const unknown = runInstaller([
      "--print-asset",
      "--version",
      VERSION,
      "--platform",
      "linux",
      "--arch",
      "x64",
      "--libc",
      "uclibc",
    ]);
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.stderr.toString()).toContain("expected glibc or musl");
  });

  test("downloads the musl archive on a musl host", async () => {
    const dir = tempDir("routstrd-install-musl-host-");
    const installDir = join(dir, "bin");
    const bin = stubLdd(dir, "musl libc (aarch64)\nVersion 1.2.5");
    // Only the musl asset is served, so a glibc name would 404. --platform and
    // --arch are pinned because the host running the test is not the host being
    // installed for; libc detection still runs.
    const asset = releaseArchiveName(VERSION, "linux", "x64", "musl");
    const archive = buildArchive(dir, VERSION);
    const origin = serveFakeRelease({
      asset,
      archive,
      checksums: `${sha256Hex(archive)}  ${asset}\n`,
    });

    const result = await runInstallerAsync(
      [
        "--version",
        VERSION,
        "--platform",
        "linux",
        "--arch",
        "x64",
        "--dir",
        installDir,
        "--api-base-url",
        `${origin}/broken`,
        "--download-base-url",
        `${origin}/dl`,
      ],
      { PATH: `${bin}:${process.env.PATH}` },
    );

    expect(result.stderr).toContain("Installing routstrd v9.9.9 (linux-x64-musl)");
    expect(result.exitCode).toBe(0);
    expect(statSync(join(installDir, "routstrd")).isFile()).toBe(true);
  });

  test("accepts a v-prefixed version", () => {
    const result = runInstaller([
      "--print-asset",
      "--version",
      `v${VERSION}`,
      "--platform",
      "linux",
      "--arch",
      "x64",
    ]);
    expect(result.stdout.toString().trim()).toBe(releaseArchiveName(VERSION, "linux", "x64"));
  });

  test("rejects unsupported platforms and architectures", () => {
    for (const args of [
      ["--print-asset", "--version", VERSION, "--platform", "windows", "--arch", "x64"],
      ["--print-asset", "--version", VERSION, "--platform", "linux", "--arch", "riscv64"],
      ["--print-asset", "--version", "../../etc/passwd", "--platform", "linux", "--arch", "x64"],
    ]) {
      const result = runInstaller(args);
      expect(result.exitCode).not.toBe(0);
    }
  });

  test("installs the executable from a release archive", async () => {
    const dir = tempDir("routstrd-install-e2e-");
    const installDir = join(dir, "bin");
    const asset = releaseArchiveName(VERSION, process.platform, process.arch);
    const archive = buildArchive(dir, VERSION);
    const origin = serveFakeRelease({
      asset,
      archive,
      checksums: `${sha256Hex(archive)}  ${asset}\n`,
    });

    const result = await runInstallerAsync([
      "--dir",
      installDir,
      "--api-base-url",
      origin,
      "--download-base-url",
      `${origin}/dl`,
    ]);

    expect(result.stderr).toContain(`Installed routstrd v${VERSION}`);
    expect(result.exitCode).toBe(0);

    const target = join(installDir, "routstrd");
    expect(statSync(target).mode & 0o111).not.toBe(0);
    const version = Bun.spawnSync([target, "--version"]);
    expect(version.stdout.toString().trim()).toBe(VERSION);
  });

  test("installs a specific version without querying the API", async () => {
    const dir = tempDir("routstrd-install-pinned-");
    const installDir = join(dir, "bin");
    const asset = releaseArchiveName(VERSION, process.platform, process.arch);
    const archive = buildArchive(dir, VERSION);
    const origin = serveFakeRelease({
      asset,
      archive,
      checksums: `${sha256Hex(archive)}  ${asset}\n`,
    });

    const result = await runInstallerAsync([
      "--version",
      VERSION,
      "--dir",
      installDir,
      "--api-base-url",
      `${origin}/broken`,
      "--download-base-url",
      `${origin}/dl`,
    ]);

    expect(result.exitCode).toBe(0);
    expect(statSync(join(installDir, "routstrd")).isFile()).toBe(true);
  });

  test("refuses to install when the checksum does not match", async () => {
    const dir = tempDir("routstrd-install-tampered-");
    const installDir = join(dir, "bin");
    const asset = releaseArchiveName(VERSION, process.platform, process.arch);
    const archive = buildArchive(dir, VERSION);
    const origin = serveFakeRelease({
      asset,
      archive,
      checksums: `${sha256Hex(new TextEncoder().encode("tampered"))}  ${asset}\n`,
    });

    const result = await runInstallerAsync([
      "--dir",
      installDir,
      "--api-base-url",
      origin,
      "--download-base-url",
      `${origin}/dl`,
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("checksum mismatch");
    expect(() => statSync(join(installDir, "routstrd"))).toThrow();
  });

  test("reports a missing asset for the current platform", async () => {
    const dir = tempDir("routstrd-install-missing-");
    const origin = serveFakeRelease({
      asset: releaseArchiveName(VERSION, process.platform, process.arch),
      omitAsset: true,
    });

    const result = await runInstallerAsync([
      "--dir",
      join(dir, "bin"),
      "--api-base-url",
      origin,
      "--download-base-url",
      `${origin}/dl`,
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("may not include a build");
  });

  test("reports a release without SHA256SUMS", async () => {
    const dir = tempDir("routstrd-install-nosums-");
    const asset = releaseArchiveName(VERSION, process.platform, process.arch);
    const archive = buildArchive(dir, VERSION);
    const origin = serveFakeRelease({ asset, archive, checksums: "" });

    const result = await runInstallerAsync([
      "--dir",
      join(dir, "bin"),
      "--api-base-url",
      origin,
      "--download-base-url",
      `${origin}/dl`,
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("does not contain");
  });

  test("honours ROUTSTRD_INSTALL_DIR when --dir is absent", async () => {
    const dir = tempDir("routstrd-install-env-");
    const installDir = join(dir, "bin");
    const asset = releaseArchiveName(VERSION, process.platform, process.arch);
    const archive = buildArchive(dir, VERSION);
    const origin = serveFakeRelease({
      asset,
      archive,
      checksums: `${sha256Hex(archive)}  ${asset}\n`,
    });

    const result = await runInstallerAsync(
      [
        "--api-base-url",
        origin,
        "--download-base-url",
        `${origin}/dl`,
      ],
      { ROUTSTRD_INSTALL_DIR: installDir },
    );

    expect(result.exitCode).toBe(0);
    const installed = join(installDir, "routstrd");
    expect(statSync(installed).isFile()).toBe(true);
    expect(statSync(installed).mode & 0o111).not.toBe(0);
  });

  test("prints the asset without curl, wget or HOME", () => {
    // --print-asset performs no install and, with --version, no network access,
    // so it must not require an HTTP client or an install directory. /bin/sh is
    // addressed absolutely because PATH is deliberately stripped.
    const result = Bun.spawnSync(
      [
        "/bin/sh",
        INSTALL_SCRIPT,
        "--print-asset",
        "--version",
        VERSION,
        "--platform",
        "linux",
        "--arch",
        "x64",
      ],
      { env: { PATH: "/nonexistent" }, stdout: "pipe", stderr: "pipe" },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe(releaseArchiveName(VERSION, "linux", "x64"));
  });

  test("refuses a release whose binary reports the wrong version", async () => {
    const dir = tempDir("routstrd-install-wrong-version-");
    const installDir = join(dir, "bin");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, "routstrd"), "#!/bin/sh\necho old\n");
    const asset = releaseArchiveName(VERSION, process.platform, process.arch);
    const archive = buildArchive(dir, "0.0.1");
    const origin = serveFakeRelease({
      asset,
      archive,
      checksums: `${sha256Hex(archive)}  ${asset}\n`,
    });

    const result = await runInstallerAsync([
      "--dir",
      installDir,
      "--api-base-url",
      origin,
      "--download-base-url",
      `${origin}/dl`,
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("reported version");
    // The previous install must survive a rejected update.
    expect(readFileSync(join(installDir, "routstrd"), "utf8")).toContain("old");
  });

  for (const [platform, libc] of [["linux", "glibc"], ["linux", "musl"], ["darwin", ""]] as const) {
    test(`reports the exec failure for ${platform} ${libc} without replacing the old binary`, async () => {
      const dir = tempDir("routstrd-install-cannot-exec-");
      const installDir = join(dir, "bin");
      mkdirSync(installDir, { recursive: true });
      writeFileSync(join(installDir, "routstrd"), "#!/bin/sh\necho old\n");
      // --platform / --arch would skip the native version probe. Stub uname instead.
      const uname = join(installDir, "uname");
      writeFileSync(uname, `#!/bin/sh\ncase "$1" in -s) echo ${platform === "linux" ? "Linux" : "Darwin"};; -m) echo aarch64;; esac\n`, { mode: 0o755 });
      const asset = releaseArchiveName(VERSION, platform, "arm64", libc || "glibc");
      // The payload cannot be exec'd at all -- what a glibc-only build does on a
      // musl host, where /lib/ld-linux-*.so.1 does not exist. Reporting a version
      // mismatch here sent users looking for a broken release.
      const archive = buildArchive(dir, VERSION, { interpreter: "/nonexistent/ld-linux.so.1" });
      const origin = serveFakeRelease({
        asset,
        archive,
        checksums: `${sha256Hex(archive)}  ${asset}\n`,
      });

      const result = await runInstallerAsync([
        "--dir",
        installDir,
        "--api-base-url",
        origin,
        "--download-base-url",
        `${origin}/dl`,
      ], { PATH: `${installDir}:${process.env.PATH}`, ROUTSTRD_LIBC: libc });

      expect(result.exitCode).not.toBe(0);
      // The shell's own exec error is carried into the message. bash says "bad
      // interpreter: No such file or directory", dash says "not found".
      expect(result.stderr).toMatch(/could not run on this system \(exit \d+\)/);
      expect(result.stderr).toMatch(/not found|bad interpreter/);
      expect(result.stderr.includes("The glibc build needs")).toBe(libc === "glibc");
      expect(result.stderr.includes("  apk add libstdc++")).toBe(libc === "musl");
      expect(result.stderr).not.toContain("reported version");
      // A binary that cannot run must not replace a working install.
      expect(readFileSync(join(installDir, "routstrd"), "utf8")).toContain("old");
    });
  }

  test("accepts a staged binary that reports a v-prefixed version", async () => {
    const dir = tempDir("routstrd-install-vprefixed-binary-");
    const installDir = join(dir, "bin");
    const asset = releaseArchiveName(VERSION, process.platform, process.arch);
    const archive = buildArchive(dir, `v${VERSION}`);
    const origin = serveFakeRelease({
      asset,
      archive,
      checksums: `${sha256Hex(archive)}  ${asset}\n`,
    });

    const result = await runInstallerAsync([
      "--dir",
      installDir,
      "--api-base-url",
      origin,
      "--download-base-url",
      `${origin}/dl`,
    ]);

    expect(result.exitCode).toBe(0);
    expect(statSync(join(installDir, "routstrd")).isFile()).toBe(true);
  });

  test("rejects an oversized SHA256SUMS", async () => {
    const dir = tempDir("routstrd-install-big-sums-");
    const asset = releaseArchiveName(VERSION, process.platform, process.arch);
    const archive = buildArchive(dir, VERSION);
    const origin = serveFakeRelease({
      asset,
      archive,
      checksums: `${sha256Hex(archive)}  ${asset}\n${"a".repeat(2 * 1024 * 1024)}\n`,
    });

    const result = await runInstallerAsync([
      "--dir",
      join(dir, "bin"),
      "--api-base-url",
      origin,
      "--download-base-url",
      `${origin}/dl`,
    ]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("SHA256SUMS is unexpectedly large");
  });

  test(
    "exits without installing when interrupted mid-download",
    async () => {
      const dir = tempDir("routstrd-install-interrupt-");
      const installDir = join(dir, "bin");
      const tmpParent = join(dir, "tmp");
      mkdirSync(tmpParent, { recursive: true });
      const asset = releaseArchiveName(VERSION, process.platform, process.arch);
      const archive = buildArchive(dir, VERSION);
      const origin = serveFakeRelease({
        asset,
        archive,
        checksums: `${sha256Hex(archive)}  ${asset}\n`,
        assetDelayMs: 2000,
      });

      const proc = Bun.spawn(
        [
          "sh",
          INSTALL_SCRIPT,
          "--dir",
          installDir,
          "--api-base-url",
          origin,
          "--download-base-url",
          `${origin}/dl`,
        ],
        { env: { ...process.env, TMPDIR: tmpParent }, stdout: "pipe", stderr: "pipe" },
      );

      // Signal while the archive download is still in flight. The installer must
      // report the interrupt, exit non-zero and clean up after itself, rather
      // than resuming into a misleading follow-on failure (or an install).
      await Bun.sleep(300);
      proc.kill();

      const [exitCode, stderr] = await Promise.all([
        Promise.race([proc.exited, Bun.sleep(8000).then(() => -1)]),
        new Response(proc.stderr).text(),
      ]);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("Interrupted.");
      expect(readdirSync(tmpParent)).toEqual([]);
      expect(() => statSync(join(installDir, "routstrd"))).toThrow();
    },
    15000,
  );

  describe("code-signature repair", () => {
    /**
     * Installs a darwin-arm64 release with stubbed uname/codesign first on PATH.
     * --platform/--arch are pinned, which skips install.sh's version check: the
     * Mach-O payload cannot run on this host. The signature handling under test
     * runs either way.
     */
    async function install(options: {
      machO: boolean;
      alreadyValid?: boolean;
      signFails?: boolean;
    }) {
      const dir = tempDir("routstrd-install-signature-");
      const installDir = join(dir, "bin");
      const stubs = stubCodesign(dir, options);
      const asset = releaseArchiveName(VERSION, "darwin", "arm64");
      const archive = buildArchive(dir, VERSION, { machO: options.machO });
      const origin = serveFakeRelease({
        asset,
        archive,
        checksums: `${sha256Hex(archive)}  ${asset}\n`,
      });

      const result = await runInstallerAsync(
        [
          "--dir",
          installDir,
          "--platform",
          "darwin",
          "--arch",
          "arm64",
          "--api-base-url",
          origin,
          "--download-base-url",
          `${origin}/dl`,
        ],
        { PATH: `${stubs.bin}:${process.env.PATH ?? ""}` },
      );
      return { ...result, installDir, report: stubs.report() };
    }

    test("repairs a stale signature after staging, before installing", async () => {
      const { exitCode, stderr, installDir, report } = await install({ machO: true });

      expect(exitCode).toBe(0);
      expect(stderr).toContain("Repairing invalid code signature on routstrd");
      expect(report).toContain("--force --sign - --timestamp=none");
      expect(statSync(join(installDir, "routstrd")).mode & 0o111).not.toBe(0);
    });

    test("leaves an already valid signature untouched", async () => {
      const { exitCode, report } = await install({
        machO: true,
        alreadyValid: true,
      });

      expect(exitCode).toBe(0);
      expect(report).toContain("--verify");
      expect(report).not.toContain("--force");
    });

    test("never calls codesign for a non-Mach-O payload", async () => {
      const { exitCode, report } = await install({ machO: false });

      expect(exitCode).toBe(0);
      expect(report).toBe("");
    });

    test("fails instead of installing a binary it cannot repair", async () => {
      const { exitCode, stderr, installDir } = await install({
        machO: true,
        signFails: true,
      });

      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("could not re-sign routstrd");
      // codesign's own diagnostics must survive into the failure message.
      expect(stderr).toContain("simulated failure: not signed at all");
      expect(readdirSync(installDir)).toEqual([]);
    });
  });
});
