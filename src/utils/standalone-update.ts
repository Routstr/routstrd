import { createHash, randomBytes } from "crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";

const RELEASES_API = "https://api.github.com/repos/Routstr/routstrd/releases/latest";
/** Time allowed to connect and receive response headers. */
const CONNECT_TIMEOUT_MS = 30_000;
/** Time allowed to download a release archive once headers have arrived. */
const TRANSFER_TIMEOUT_MS = 300_000;
const PROCESS_TIMEOUT_MS = 30_000;
const MAX_ARCHIVE_BYTES = 250 * 1024 * 1024;
const MAX_CHECKSUM_BYTES = 1024 * 1024;

export type UpdateTimeouts = {
  connectMs?: number;
  transferMs?: number;
};

/**
 * Mach-O magic numbers, as they appear in the first four bytes of a file.
 * A standalone `bun build --compile` artifact is always one of these; a shell
 * script or other non-binary payload is not.
 */
const MACHO_MAGICS = new Set([
  "feedface", // 32-bit, big endian
  "feedfacf", // 64-bit, big endian
  "cefaedfe", // 32-bit, little endian
  "cffaedfe", // 64-bit, little endian
  "cafebabe", // universal (fat) binary
  "bebafeca", // universal (fat) binary, reversed
]);

type ReleaseAsset = {
  name: string;
  browser_download_url: string;
};

type GithubRelease = {
  tag_name: string;
  assets: ReleaseAsset[];
};

export type StandaloneRelease = {
  version: string;
  archive: ReleaseAsset;
  checksums: ReleaseAsset;
};

function normalizeVersion(version: string): string {
  return version.replace(/^v/, "");
}

export type Libc = "glibc" | "musl";

/**
 * musl's dynamic loader, per architecture. Its presence is what makes a Linux
 * host musl: a musl-linked binary cannot start without it, and a glibc host
 * never has it.
 */
const MUSL_LOADERS: Record<string, string[]> = {
  x64: ["/lib/ld-musl-x86_64.so.1", "/usr/lib/ld-musl-x86_64.so.1"],
  arm64: ["/lib/ld-musl-aarch64.so.1", "/usr/lib/ld-musl-aarch64.so.1"],
};

/**
 * The C library this process runs against. Linux release archives carry the libc
 * in their name because musl and glibc builds are ABI-incompatible; macOS has a
 * single C library and no suffix.
 */
export function detectLibc(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Libc {
  if (platform !== "linux") return "glibc";
  const loaders = MUSL_LOADERS[arch] ?? [];
  return loaders.some((loader) => existsSync(loader)) ? "musl" : "glibc";
}

/**
 * Release asset name for a platform/architecture/libc combination. `libc`
 * defaults to glibc because that is what every archive before the musl builds
 * was; callers that can do better pass detectLibc().
 */
export function releaseArchiveName(
  version: string,
  platform: NodeJS.Platform,
  arch: string,
  libc: Libc = "glibc",
): string {
  if (platform !== "linux" && platform !== "darwin") {
    throw new Error(`Standalone updates are not supported on ${platform}.`);
  }
  if (arch !== "x64" && arch !== "arm64") {
    throw new Error(`Standalone updates are not supported on ${platform}-${arch}.`);
  }
  const libcSuffix = platform === "linux" && libc === "musl" ? "-musl" : "";
  return `routstrd-v${normalizeVersion(version)}-${platform}-${arch}${libcSuffix}.tar.gz`;
}

type FetchOptions = {
  maxBytes?: number;
  connectTimeoutMs?: number;
  transferTimeoutMs?: number;
};

/**
 * Fetch `url` and hand the response to `consume` while it is still covered by a
 * deadline. The connect+header phase gets the short `CONNECT_TIMEOUT_MS`; once
 * headers are in, the deadline is relaxed to the (much longer)
 * `transferTimeoutMs` so that a slow-but-progressing download is not killed for
 * failing to fit a 38 MB archive into the connect budget.
 */
async function fetchOrThrow<T>(
  url: string,
  fetchImpl: typeof fetch,
  {
    maxBytes = MAX_CHECKSUM_BYTES,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    transferTimeoutMs = CONNECT_TIMEOUT_MS,
  }: FetchOptions,
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let deadlineHit = false;
  let phase: "connect" | "transfer" = "connect";
  const startDeadline = (ms: number) =>
    setTimeout(() => {
      deadlineHit = true;
      controller.abort();
    }, ms);
  let timer = startDeadline(connectTimeoutMs);

  try {
    const response = await fetchImpl(url, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "routstrd",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Download failed (${response.status}) for ${url}`);
    }
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(`Download is too large (${contentLength} bytes) for ${url}`);
    }

    // Headers are in: the body gets its own, larger budget.
    phase = "transfer";
    clearTimeout(timer);
    timer = startDeadline(transferTimeoutMs);

    return await consume(response);
  } catch (error) {
    if (deadlineHit) {
      const seconds = Math.round(
        (phase === "connect" ? connectTimeoutMs : transferTimeoutMs) / 1000,
      );
      const what = phase === "connect" ? "Connecting to" : "Downloading from";
      throw new Error(`${what} ${url} timed out after ${seconds}s.`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForExit(
  proc: { exited: Promise<number>; kill(): void },
  label: string,
): Promise<number> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      proc.exited,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          proc.kill();
          reject(new Error(`${label} timed out.`));
        }, PROCESS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function getLatestStandaloneRelease(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  fetchImpl: typeof fetch = fetch,
  timeouts: UpdateTimeouts = {},
  libc: Libc = detectLibc(platform, arch),
): Promise<StandaloneRelease> {
  const release = await fetchOrThrow(
    RELEASES_API,
    fetchImpl,
    {
      connectTimeoutMs: timeouts.connectMs,
      transferTimeoutMs: timeouts.transferMs,
    },
    async (response) => (await response.json()) as GithubRelease,
  );
  const version = normalizeVersion(release.tag_name || "");
  if (!/^\d+\.\d+\.\d+/.test(version)) {
    throw new Error("The latest GitHub Release has an invalid version tag.");
  }

  const archiveName = releaseArchiveName(version, platform, arch, libc);
  const archive = release.assets.find((asset) => asset.name === archiveName);
  const checksums = release.assets.find((asset) => asset.name === "SHA256SUMS");
  if (!archive || !checksums) {
    throw new Error(`GitHub Release v${version} is missing ${archiveName} or SHA256SUMS.`);
  }
  return { version, archive, checksums };
}

export function expectedChecksum(contents: string, filename: string): string {
  for (const line of contents.split("\n")) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match?.[2] === filename) return match[1]!.toLowerCase();
  }
  throw new Error(`SHA256SUMS does not contain ${filename}.`);
}

export function sha256(bytes: ArrayBuffer | Uint8Array): string {
  return createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
}

export function isMachO(path: string): boolean {
  let fd: number | undefined;
  try {
    // Read only the magic bytes: a standalone binary is tens of megabytes and
    // there is no reason to pull all of it into memory for a 4-byte check.
    fd = openSync(path, "r");
    const header = Buffer.alloc(4);
    if (readSync(fd, header, 0, 4, 0) !== 4) return false;
    return MACHO_MAGICS.has(header.toString("hex"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

type CodesignRun = {
  exitCode: number;
  /** codesign explains itself on stderr; keep it for failure messages. */
  stderr: string;
};

/**
 * Run codesign, returning its exit code and stderr, or `null` when codesign is
 * not available at all (non-macOS, or a stripped-down environment). `null` is
 * distinct from a non-zero exit code, which means codesign ran and reported a
 * problem with the file.
 */
function runCodesign(args: string[]): CodesignRun | null {
  try {
    const proc = Bun.spawnSync(["codesign", ...args], {
      stdout: "ignore",
      stderr: "pipe",
      timeout: PROCESS_TIMEOUT_MS,
    });
    const stderr = proc.stderr ? proc.stderr.toString().trim() : "";
    return { exitCode: proc.exitCode ?? 1, stderr };
  } catch {
    return null;
  }
}

/**
 * Repair a stale ad-hoc code signature on a downloaded Mach-O binary.
 *
 * `bun build --compile` appends its standalone payload after the linker's
 * ad-hoc signature, so the embedded CodeDirectory no longer describes the
 * bytes on disk. macOS 15+ validates code pages lazily and SIGKILLs the
 * process on the first mismatching page (`Killed: 9` / exit 137), which is
 * what the version check below would otherwise hit.
 *
 * Re-signing ad-hoc restores a valid signature without touching the payload.
 * A signature that already verifies — for example a release properly signed
 * with a Developer ID and notarized — is left untouched, so a working
 * signature is never weakened. Only a signature macOS is already rejecting is
 * replaced; the payload it covers has already been verified against the
 * release SHA256SUMS.
 */
export function ensureValidSignature(path: string): void {
  // Check the file type first: it is a cheap local read, and it keeps the
  // "non-Mach-O payloads are untouched" contract testable off macOS.
  if (!isMachO(path)) return;
  if (process.platform !== "darwin") return;

  const verified = runCodesign(["--verify", path]);
  if (verified === null || verified.exitCode === 0) return;

  const repaired = runCodesign([
    "--force",
    "--sign",
    "-",
    "--timestamp=none",
    path,
  ]);
  const rechecked = runCodesign(["--verify", path]);
  if (rechecked !== null && rechecked.exitCode !== 0) {
    const detail = [repaired?.stderr, rechecked.stderr]
      .filter((line): line is string => Boolean(line))
      .join("; ");
    throw new Error(
      `Could not repair the code signature on ${basename(path)}. ` +
        "macOS would kill it on launch (SIGKILL / exit 137)." +
        (detail ? ` codesign: ${detail}` : ""),
    );
  }
}

async function verifyCandidate(path: string, version: string): Promise<void> {
  const proc = Bun.spawn([path, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, outputText, errorText] = await Promise.all([
    waitForExit(proc, "Downloaded binary validation"),
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const output = outputText.trim();
  const error = errorText.trim();
  if (code !== 0 || normalizeVersion(output) !== normalizeVersion(version)) {
    throw new Error(
      `Downloaded binary failed version validation.${error ? ` ${error}` : ""}`,
    );
  }
}

export async function installStandaloneRelease(
  release: StandaloneRelease,
  executablePath: string = process.execPath,
  fetchImpl: typeof fetch = fetch,
  timeouts: UpdateTimeouts = {},
): Promise<void> {
  const connectMs = timeouts.connectMs ?? CONNECT_TIMEOUT_MS;
  const transferMs = timeouts.transferMs ?? TRANSFER_TIMEOUT_MS;
  /** SHA256SUMS is a few hundred bytes, so it gets the short budget, not the archive's. */
  const checksumMs = connectMs;
  const tempDir = mkdtempSync(join(tmpdir(), "routstrd-update-"));
  const archivePath = join(tempDir, release.archive.name);
  const stagedPath = `${executablePath}.update-${randomBytes(12).toString("hex")}`;

  try {
    const [archiveBytes, checksums] = await Promise.all([
      fetchOrThrow(
        release.archive.browser_download_url,
        fetchImpl,
        { maxBytes: MAX_ARCHIVE_BYTES, connectTimeoutMs: connectMs, transferTimeoutMs: transferMs },
        async (response) => {
          const bytes = await response.arrayBuffer();
          if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
            throw new Error(`Download is too large (${bytes.byteLength} bytes).`);
          }
          return bytes;
        },
      ),
      fetchOrThrow(
        release.checksums.browser_download_url,
        fetchImpl,
        { connectTimeoutMs: connectMs, transferTimeoutMs: checksumMs },
        async (response) => {
          const contents = await response.text();
          if (Buffer.byteLength(contents) > MAX_CHECKSUM_BYTES) {
            throw new Error("SHA256SUMS is too large.");
          }
          return contents;
        },
      ),
    ]);
    const expected = expectedChecksum(checksums, release.archive.name);
    const actual = sha256(archiveBytes);
    if (actual !== expected) {
      throw new Error(
        `Checksum mismatch for ${release.archive.name}: expected ${expected}, got ${actual}.`,
      );
    }
    writeFileSync(archivePath, new Uint8Array(archiveBytes));

    const extract = Bun.spawn(["tar", "-xzf", archivePath, "-C", tempDir], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const [extractCode, extractErrorText] = await Promise.all([
      waitForExit(extract, "Archive extraction"),
      new Response(extract.stderr).text(),
    ]);
    const extractError = extractErrorText.trim();
    if (extractCode !== 0) {
      throw new Error(`Could not extract ${release.archive.name}. ${extractError}`.trim());
    }

    const extractedPath = join(tempDir, "routstrd");
    const mode = statSync(executablePath).mode & 0o777;
    copyFileSync(extractedPath, stagedPath, constants.COPYFILE_EXCL);
    chmodSync(stagedPath, mode || 0o755);
    // Must run before verifyCandidate: a stale signature makes macOS kill the
    // binary on first page-in, so the version check would fail spuriously.
    ensureValidSignature(stagedPath);
    await verifyCandidate(stagedPath, release.version);
    renameSync(stagedPath, executablePath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not update ${basename(executablePath)} in place. ${detail}`,
      { cause: error },
    );
  } finally {
    rmSync(stagedPath, { force: true });
    rmSync(tempDir, { recursive: true, force: true });
  }
}
