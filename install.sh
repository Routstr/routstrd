#!/bin/sh
# routstrd installer for standalone releases.
#
#   curl -fsSL https://github.com/Routstr/routstrd/releases/latest/download/install.sh | sh
#
# Downloads the standalone archive for this platform (and, on Linux, this C
# library: glibc or musl) from the GitHub Release, verifies it against the release
# SHA256SUMS, and installs the `routstrd` executable. Needs only `sh`, `tar`,
# `curl` (or `wget`) and a SHA256 tool -- not Bun, Node.js, or npm.
#
# Options (also available as ROUTSTRD_* environment variables): run this file
# with --help, or see the usage text below, for the full list.

set -eu

REPO="${ROUTSTRD_REPO:-Routstr/routstrd}"
API_BASE_URL="${ROUTSTRD_API_BASE_URL:-https://api.github.com}"
EXPLICIT_DOWNLOAD_BASE_URL="${ROUTSTRD_DOWNLOAD_BASE_URL:-}"
VERSION="${ROUTSTRD_VERSION:-}"
PLATFORM="${ROUTSTRD_PLATFORM:-}"
ARCH="${ROUTSTRD_ARCH:-}"
LIBC="${ROUTSTRD_LIBC:-}"
INSTALL_DIR="${ROUTSTRD_INSTALL_DIR:-}"
PRINT_ASSET=0
PLATFORM_DETECTED=0
ARCH_DETECTED=0
MAX_ARCHIVE_BYTES=262144000
MAX_CHECKSUMS_BYTES=1048576
CONNECT_TIMEOUT_SECS=10
API_TIMEOUT_SECS=60
DOWNLOAD_TIMEOUT_SECS=900

say() { printf '%s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# Prints "glibc" or "musl" for this Linux host.
#
# `ldd --version` is the portable probe: musl's prints "musl libc (aarch64)",
# glibc's prints "ldd (GNU libc) 2.35". BusyBox ldd prints neither, so fall back
# to the loader itself -- a musl system always has /lib/ld-musl-*.so.1, a glibc
# one /lib/ld-linux-*.so.1 -- and assume glibc if even that is inconclusive,
# since that is what every release before the musl builds assumed.
detect_libc() {
  if command -v ldd >/dev/null 2>&1; then
    libc_probe="$(ldd --version 2>&1 | head -n 1 || true)"
    case "$libc_probe" in
      *musl*) printf 'musl\n'; return 0 ;;
      *GLIBC*|*glibc*|*GNU*) printf 'glibc\n'; return 0 ;;
    esac
  fi
  for musl_loader in /lib/ld-musl-*.so.1 /usr/lib/ld-musl-*.so.1; do
    if [ -e "$musl_loader" ]; then printf 'musl\n'; return 0; fi
  done
  printf 'glibc\n'
}

# A standalone `bun build --compile` musl binary links libstdc++ dynamically,
# which Alpine does not install by default. Detection is best-effort (a
# non-standard lib directory reads as missing), so this only ever warns.
has_libstdcpp() {
  for libstdcpp in /usr/lib/libstdc++.so.6 /lib/libstdc++.so.6; do
    if [ -e "$libstdcpp" ]; then return 0; fi
  done
  return 1
}

usage() {
  cat <<'EOF'
Install routstrd from a standalone GitHub Release.

Usage: sh install.sh [options]

Options:
  --version <version>        Install a specific version (default: latest)
  --dir <path>               Install directory (default: $HOME/.local/bin)
  --install-dir <path>       Alias for --dir
  --platform <platform>      Override platform detection (linux|darwin)
  --arch <arch>              Override architecture detection (x64|arm64)
  --libc <libc>              Override Linux C library detection (glibc|musl)
  --repo <owner/name>        GitHub repository (default: Routstr/routstrd)
  --api-base-url <url>       GitHub API base URL (testing/mirrors)
  --download-base-url <url>  Release download base URL (testing/mirrors)
  --print-asset              Print the resolved asset name and exit
  --help                     Show this help

Environment: ROUTSTRD_VERSION, ROUTSTRD_INSTALL_DIR, ROUTSTRD_PLATFORM,
  ROUTSTRD_ARCH, ROUTSTRD_LIBC, ROUTSTRD_REPO, ROUTSTRD_API_BASE_URL,
  ROUTSTRD_DOWNLOAD_BASE_URL, GITHUB_TOKEN (for API rate limits)
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version) [ $# -ge 2 ] || die "--version requires a value"; VERSION="$2"; shift 2 ;;
    --dir|--install-dir) [ $# -ge 2 ] || die "$1 requires a value"; INSTALL_DIR="$2"; shift 2 ;;
    --platform) [ $# -ge 2 ] || die "--platform requires a value"; PLATFORM="$2"; shift 2 ;;
    --arch) [ $# -ge 2 ] || die "--arch requires a value"; ARCH="$2"; shift 2 ;;
    --libc) [ $# -ge 2 ] || die "--libc requires a value"; LIBC="$2"; shift 2 ;;
    --repo) [ $# -ge 2 ] || die "--repo requires a value"; REPO="$2"; shift 2 ;;
    --api-base-url) [ $# -ge 2 ] || die "--api-base-url requires a value"; API_BASE_URL="$2"; shift 2 ;;
    --download-base-url) [ $# -ge 2 ] || die "--download-base-url requires a value"; EXPLICIT_DOWNLOAD_BASE_URL="$2"; shift 2 ;;
    --print-asset) PRINT_ASSET=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) die "unknown option '$1' (try --help)" ;;
  esac
done

if [ -n "$EXPLICIT_DOWNLOAD_BASE_URL" ]; then
  DOWNLOAD_BASE_URL="$EXPLICIT_DOWNLOAD_BASE_URL"
else
  DOWNLOAD_BASE_URL="https://github.com/${REPO}/releases/download"
fi

if [ -z "$PLATFORM" ]; then
  case "$(uname -s)" in
    Linux) PLATFORM=linux ;;
    Darwin) PLATFORM=darwin ;;
    *) die "unsupported operating system '$(uname -s)'; releases cover Linux and macOS." ;;
  esac
  PLATFORM_DETECTED=1
fi

if [ -z "$ARCH" ]; then
  case "$(uname -m)" in
    x86_64|amd64)
      ARCH=x64
      # Under Rosetta, uname reports x86_64 on arm64 Macs; prefer the native build.
      if [ "$PLATFORM" = darwin ] \
        && [ "$(sysctl -n hw.optional.arm64 2>/dev/null)" = "1" ]; then
        ARCH=arm64
      fi
      ;;
    arm64|aarch64) ARCH=arm64 ;;
    *) die "unsupported architecture '$(uname -m)'; releases cover x64 and arm64." ;;
  esac
  ARCH_DETECTED=1
fi

case "$PLATFORM" in
  linux|darwin) ;;
  *) die "unsupported platform '$PLATFORM'; expected linux or darwin." ;;
esac

case "$ARCH" in
  x64|arm64) ;;
  *) die "unsupported architecture '$ARCH'; expected x64 or arm64." ;;
esac

# musl and glibc are ABI-incompatible, so Linux archives carry the libc in their
# name. macOS has one C library, so it has no suffix and rejects --libc.
LIBC_SUFFIX=""
if [ "$PLATFORM" = darwin ]; then
  [ -z "$LIBC" ] || die "--libc applies to Linux releases only."
else
  if [ -z "$LIBC" ]; then
    LIBC="$(detect_libc)"
  fi
  case "$LIBC" in
    glibc) ;;
    musl) LIBC_SUFFIX="-musl" ;;
    *) die "unsupported libc '$LIBC'; expected glibc or musl." ;;
  esac
fi

# Resolved lazily by require_http_client, so --print-asset does not need either.
HTTP_CLIENT=""
require_http_client() {
  if [ -n "$HTTP_CLIENT" ]; then
    return 0
  fi
  if command -v curl >/dev/null 2>&1; then
    HTTP_CLIENT=curl
  elif command -v wget >/dev/null 2>&1; then
    HTTP_CLIENT=wget
  else
    die "curl or wget is required to download routstrd."
  fi
}

fetch_stdout() {
  require_http_client
  if [ "$HTTP_CLIENT" = curl ]; then
    curl -fsSL --connect-timeout "$CONNECT_TIMEOUT_SECS" \
      --max-time "$API_TIMEOUT_SECS" --retry 3 \
      -H "Accept: application/vnd.github+json" \
      ${GITHUB_TOKEN:+-H "Authorization: Bearer ${GITHUB_TOKEN}"} "$1"
  else
    wget -qO- --timeout="$API_TIMEOUT_SECS" --tries=3 \
      --header="Accept: application/vnd.github+json" \
      ${GITHUB_TOKEN:+--header="Authorization: Bearer ${GITHUB_TOKEN}"} "$1"
  fi
}

fetch_file() {
  require_http_client
  if [ "$HTTP_CLIENT" = curl ]; then
    curl -fsSL --connect-timeout "$CONNECT_TIMEOUT_SECS" \
      --max-time "$DOWNLOAD_TIMEOUT_SECS" --retry 3 \
      -o "$2" "$1"
  else
    wget -qO "$2" --timeout="$DOWNLOAD_TIMEOUT_SECS" --tries=3 "$1"
  fi
}

if [ -z "$VERSION" ]; then
  if ! release_json="$(fetch_stdout "${API_BASE_URL}/repos/${REPO}/releases/latest")"; then
    die "could not query ${API_BASE_URL}/repos/${REPO}/releases/latest."
  fi
  tag="$(printf '%s\n' "$release_json" \
    | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
    | head -n 1)"
  [ -n "$tag" ] || die "could not read the latest release tag from ${REPO}."
  VERSION="${tag#v}"
else
  VERSION="${VERSION#v}"
fi

case "$VERSION" in
  [0-9]*) ;;
  *) die "invalid version '$VERSION'." ;;
esac
case "$VERSION" in
  *[!0-9A-Za-z.+-]*) die "invalid version '$VERSION'." ;;
esac

ASSET="routstrd-v${VERSION}-${PLATFORM}-${ARCH}${LIBC_SUFFIX}.tar.gz"
TARGET_LABEL="${PLATFORM}-${ARCH}${LIBC_SUFFIX}"

if [ "$PRINT_ASSET" = 1 ]; then
  printf '%s\n' "$ASSET"
  exit 0
fi

if [ -z "$INSTALL_DIR" ]; then
  [ -n "${HOME:-}" ] || die "HOME is not set; pass --dir or set ROUTSTRD_INSTALL_DIR."
  INSTALL_DIR="$HOME/.local/bin"
fi

if command -v sha256sum >/dev/null 2>&1; then
  SHA256_CMD="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  SHA256_CMD="shasum -a 256"
elif command -v openssl >/dev/null 2>&1; then
  SHA256_CMD="openssl_sha256"
else
  die "no SHA256 tool found (need sha256sum, shasum, or openssl)."
fi

hash_file() {
  if [ "$SHA256_CMD" = openssl_sha256 ]; then
    openssl dgst -sha256 -r "$1" | awk '{print $1}' | tr '[:upper:]' '[:lower:]'
  else
    # shellcheck disable=SC2086
    $SHA256_CMD "$1" | awk '{print $1}' | tr '[:upper:]' '[:lower:]'
  fi
}

# Mach-O magic numbers, as they appear in the first four bytes of a file.
# A standalone `bun build --compile` artifact is always one of these; a shell
# script or other non-binary payload is not.
is_macho_binary() {
  magic="$(od -An -tx1 -N4 "$1" 2>/dev/null | tr -d ' \n')" || magic=""
  case "$magic" in
    feedface|feedfacf|cefaedfe|cffaedfe|cafebabe|bebafeca) return 0 ;;
    *) return 1 ;;
  esac
}

# Renders captured codesign output as a one-line suffix for an error message.
# codesign explains itself on stderr, and without that text a failed repair is
# impossible to diagnose from a bug report.
codesign_note() {
  [ -n "$1" ] || return 0
  printf ' codesign: %s' "$(printf '%s' "$1" | tr '\n' ' ')"
}

# Repair a stale ad-hoc code signature on a downloaded Mach-O binary.
#
# `bun build --compile` appends its standalone payload after the linker's
# ad-hoc signature, so the embedded CodeDirectory no longer describes the
# bytes on disk. macOS validates code pages lazily and SIGKILLs the process on
# the first mismatching page (`Killed: 9` / exit 137) -- which is exactly what
# the version check below would otherwise hit.
#
# Re-signing ad-hoc restores a valid signature without touching the payload.
# A signature that already verifies -- for example a release properly signed
# with a Developer ID and notarized -- is left untouched, so a working
# signature is never weakened. Only a signature macOS is already rejecting is
# replaced, and the payload it covers has already been checked against
# SHA256SUMS above.
#
# $2 is the name to report in messages, for callers working on a temporary
# path: telling the user about `.routstrd.tmp.4711` helps nobody.
ensure_valid_signature() {
  sig_target="$1"
  sig_label="${2:-$(basename "$sig_target")}"
  [ "$(uname -s)" = Darwin ] || return 0
  command -v codesign >/dev/null 2>&1 || return 0
  is_macho_binary "$sig_target" || return 0
  if codesign --verify "$sig_target" >/dev/null 2>&1; then
    return 0
  fi
  say "Repairing invalid code signature on ${sig_label} (macOS)."
  if ! codesign_output="$(codesign --force --sign - --timestamp=none "$sig_target" 2>&1)"; then
    die "could not re-sign ${sig_label}; macOS would kill it on launch (SIGKILL / exit 137).$(codesign_note "$codesign_output")"
  fi
  if ! codesign_output="$(codesign --verify "$sig_target" 2>&1)"; then
    die "code signature on ${sig_label} is still invalid after re-signing.$(codesign_note "$codesign_output")"
  fi
}

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/routstrd-install.XXXXXX")" \
  || die "could not create a temporary directory."
STAGED=""
cleanup() {
  if [ -n "$STAGED" ]; then rm -f "$STAGED" 2>/dev/null || true; fi
  if [ -n "$WORKDIR" ]; then rm -rf "$WORKDIR" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'say "Interrupted."; exit 1' INT TERM

RELEASE_BASE_URL="${DOWNLOAD_BASE_URL}/v${VERSION}"
ARCHIVE="${WORKDIR}/${ASSET}"
CHECKSUMS="${WORKDIR}/SHA256SUMS"

say "Installing routstrd v${VERSION} (${TARGET_LABEL})."

if [ "$LIBC_SUFFIX" = "-musl" ] && ! has_libstdcpp; then
  say "note: the musl build links the C++ runtime, which this system does not seem to have."
  say "      If the install fails, run 'apk add libstdc++' and try again."
fi

if ! fetch_file "${RELEASE_BASE_URL}/${ASSET}" "$ARCHIVE"; then
  die "could not download ${ASSET} from ${RELEASE_BASE_URL}. Release v${VERSION} may not include a build for ${TARGET_LABEL}."
fi
if ! fetch_file "${RELEASE_BASE_URL}/SHA256SUMS" "$CHECKSUMS"; then
  die "could not download SHA256SUMS from ${RELEASE_BASE_URL}."
fi

archive_bytes="$(wc -c < "$ARCHIVE" | tr -d '[:space:]')"
[ "$archive_bytes" -le "$MAX_ARCHIVE_BYTES" ] \
  || die "${ASSET} is unexpectedly large (${archive_bytes} bytes)."

checksums_bytes="$(wc -c < "$CHECKSUMS" | tr -d '[:space:]')"
[ "$checksums_bytes" -le "$MAX_CHECKSUMS_BYTES" ] \
  || die "SHA256SUMS is unexpectedly large (${checksums_bytes} bytes)."

expected="$(grep -F "$ASSET" "$CHECKSUMS" 2>/dev/null \
  | awk -v name="$ASSET" '$2 == name || $2 == "*" name { print $1 }' \
  | head -n 1 \
  | tr '[:upper:]' '[:lower:]')"
[ -n "$expected" ] || die "SHA256SUMS does not contain ${ASSET}."

actual="$(hash_file "$ARCHIVE")"
if [ "$actual" != "$expected" ]; then
  die "checksum mismatch for ${ASSET}: expected ${expected}, got ${actual}."
fi

tar -xzf "$ARCHIVE" -C "$WORKDIR" || die "could not extract ${ASSET}."
[ -f "${WORKDIR}/routstrd" ] || die "${ASSET} does not contain a routstrd executable."

mkdir -p "$INSTALL_DIR" || die "could not create ${INSTALL_DIR}."
TARGET="${INSTALL_DIR}/routstrd"
STAGED="${INSTALL_DIR}/.routstrd.tmp.$$"

cp "${WORKDIR}/routstrd" "$STAGED" || die "could not write to ${INSTALL_DIR}."
chmod 755 "$STAGED"

# Must run before the version check below: a stale signature makes macOS kill
# the binary on first page-in, so the check would fail spuriously.
ensure_valid_signature "$STAGED" routstrd

# Validate the staged binary before replacing the target, mirroring
# installStandaloneRelease: refuse a release whose binary reports the wrong
# version rather than replacing a working install and warning about it.
# Skipped for cross-installs (--platform/--arch overrides), where the binary may
# not be able to run on this machine at all.
if [ "$PLATFORM_DETECTED" = 1 ] && [ "$ARCH_DETECTED" = 1 ]; then
  probe_stderr_file="${WORKDIR}/version-probe.stderr"
  staged_status=0
  staged_version="$("$STAGED" --version 2>"$probe_stderr_file")" || staged_status=$?
  if [ "$staged_version" != "$VERSION" ] && [ "$staged_version" != "v$VERSION" ]; then
    # Empty stdout plus a non-zero exit means the binary never ran at all. The
    # shell's own message ("not found", "Permission denied", ...) is the only
    # clue to why, so keep it: reporting "unknown" for every exec failure sends
    # users hunting for a bad release when the problem is their libc.
    if [ "$staged_status" -ne 0 ] && [ -z "$staged_version" ]; then
      # One line is the cause ("...: not found", "Error loading shared library
      # libstdc++.so.6 ..."); the loader can also emit hundreds of symbol
      # errors, so never paste all of it.
      probe_lines="$(wc -l < "$probe_stderr_file" 2>/dev/null | tr -d '[:space:]')"
      probe_note="$(head -n 1 "$probe_stderr_file" 2>/dev/null | tr -d '\r')"
      if [ "${probe_lines:-0}" -gt 1 ]; then
        probe_note="${probe_note} (+$((probe_lines - 1)) more lines)"
      fi
      say "error: the downloaded routstrd for ${TARGET_LABEL} could not run on this system (exit ${staged_status}):"
      say "  ${probe_note:-no output}"
      say ""
      if [ "$LIBC_SUFFIX" = "-musl" ]; then
        say "The musl build links the C++ runtime. On Alpine:"
        say "  apk add libstdc++"
      elif [ "$PLATFORM" = linux ]; then
        say "The glibc build needs a glibc system with a matching 64-bit userland, and"
        say "an install directory that is not mounted noexec. Android/Termux cannot run"
        say "it, and neither can a 32-bit userland behind a 64-bit kernel."
      fi
      say ""
      say "Install through Bun instead, which needs no standalone runtime:"
      say "  bun install -g routstrd"
      exit 1
    fi
    die "staged routstrd reported version '${staged_version:-unknown}' instead of '${VERSION}'."
  fi
fi

# Rename over the target so a running daemon keeps its old inode.
mv -f "$STAGED" "$TARGET" || die "could not install to ${TARGET}."
STAGED=""

say "Installed routstrd v${VERSION} to ${TARGET}"

case ":${PATH:-}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    say ""
    say "${INSTALL_DIR} is not in PATH. Add it to your shell profile:"
    say "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
