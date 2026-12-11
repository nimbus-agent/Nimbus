#!/bin/sh
# Nimbus installer for macOS + Linux (tarball or AppImage).
# Per-user, no sudo required.

set -eu

INSTALL_DIR="${HOME}/.local/bin"
BEGIN_MARKER="# >>> nimbus PATH >>>"
END_MARKER="# <<< nimbus PATH <<<"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ASSUME_YES=0
DRY_RUN=0

MODE="auto"
WANT_VERSION=""
FETCHED=0
LOCAL_REQUESTED=0
REMOTE_REQUESTED=0
CHECKSUMS_FILE=""

while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) ASSUME_YES=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --local) LOCAL_REQUESTED=1; shift ;;
    --from-release)
      REMOTE_REQUESTED=1
      # A following token that looks like another flag (or is absent) means
      # "latest" — don't swallow e.g. the --yes in `--from-release --yes`.
      case "${2:-}" in
        ""|-*) shift ;;
        *) WANT_VERSION="$2"; shift 2 ;;
      esac
      ;;
    --from-release=*)
      REMOTE_REQUESTED=1
      WANT_VERSION="${1#*=}"
      shift
      ;;
    --checksums-file)
      [ $# -ge 2 ] || { echo "Error: --checksums-file needs a path" >&2; exit 2; }
      CHECKSUMS_FILE="$2"; shift 2 ;;
    --checksums-file=*)
      CHECKSUMS_FILE="${1#*=}"; shift ;;
    -h|--help)
      cat <<EOF
Usage: $(basename "$0") [-y|--yes] [--dry-run] [--local] [--from-release [<ver>]] [--checksums-file <path>]
  -y, --yes              Skip confirmation prompts
  --dry-run              Print planned actions and exit
  --local                Require binaries staged beside this script (no network)
  --from-release [<ver>] Download a release tarball (latest, or a specific version)
  --checksums-file <path> With --from-release <ver>: check the tarball against this SHA256SUMS,
                         already verified by the caller (\`nimbus update\`), instead of fetching one
  --local and --from-release are mutually exclusive.
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

# Mirrors install.ps1's explicit throw: silently honoring the last of two
# contradictory flags is a surprise in the same class as Ruling 11 below —
# fail loudly instead of guessing which one the caller meant.
if [ "$LOCAL_REQUESTED" -eq 1 ] && [ "$REMOTE_REQUESTED" -eq 1 ]; then
  echo "Error: --local and --from-release are mutually exclusive." >&2
  exit 2
fi
# --checksums-file names the checksums of ONE release, so it needs that release named.
if [ -n "$CHECKSUMS_FILE" ]; then
  if [ "$REMOTE_REQUESTED" -ne 1 ] || [ -z "$WANT_VERSION" ]; then
    echo "Error: --checksums-file needs --from-release <ver>." >&2
    exit 2
  fi
  [ -f "$CHECKSUMS_FILE" ] || { echo "Error: --checksums-file $CHECKSUMS_FILE is not a file." >&2; exit 2; }
fi
[ "$LOCAL_REQUESTED" -eq 1 ] && MODE="local"
[ "$REMOTE_REQUESTED" -eq 1 ] && MODE="remote"

REPO="nimbus-agent/Nimbus"
BASE_URL="${NIMBUS_INSTALL_BASE_URL:-}"   # testing seam; unset in real use
DOWNLOAD_DIR=""

# A temp dir must not survive a failed or interrupted install. The path is
# guarded before removal: an unset variable would make this `rm -rf ""`, which
# is harmless today but is one edit away from not being.
#
# GNUPGHOME is deliberately NOT cleaned up here, and this script never reads
# or sets it. It is an inherited environment variable — `export
# GNUPGHOME=...` is a common, documented way to point gpg at a real keyring —
# so removing it here would delete a directory this script does not own.
# verify_signature() below uses `gpg --homedir <script-owned dir>` for every
# gpg invocation instead, which never touches $GNUPGHOME at all, and nests
# that homedir inside $DOWNLOAD_DIR so this same trap cleans it up as part of
# the download dir it already owns — no separate tracked variable needed.
cleanup() {
  [ -n "${DOWNLOAD_DIR:-}" ] && [ -d "${DOWNLOAD_DIR:-}" ] && rm -rf "$DOWNLOAD_DIR"
  return 0
}
trap cleanup EXIT INT TERM

# Pinned fingerprint of the PRIMARY Nimbus release-signing key. Embedded so no
# keyserver is contacted at install time. NOTE: this is a RELIABILITY
# measure, not a stronger trust root — an attacker who can swap this script
# can swap this key too. It defends a tampered release asset given an
# authentic script; scripts/release/nimbus-verify.sh --version <ver> is the
# real, out-of-band publisher-authenticity check.
NIMBUS_SIGNING_FPR="5A20457CCD8B53FFAA945240886ADA6B487CAB6E"
NIMBUS_SIGNING_KEY='-----BEGIN PGP PUBLIC KEY BLOCK-----

mDMEafo5vhYJKwYBBAHaRw8BAQdAJ5GZYXl/HDGCuEDLnHgVMTuRJXhZ5fceSCmK
Qi6Jj8G0N05pbWJ1cyBBZ2VudCBSZWxlYXNlIFNpZ25pbmcgPHJlbGVhc2VAbmlt
YnVzLWFnZW50LmRldj6IkwQTFgoAOxYhBFogRXzNi1P/qpRSQIhq2mtIfKtuBQJp
+jm+AhsBBQsJCAcCAiICBhUKCQgLAgQWAgMBAh4HAheAAAoJEIhq2mtIfKtuwjIA
/2wheC2uO3pTNCKKwilgaMsU8GRzs0ujJzkWoankadqjAP9VWiYFI2isRbhZaWbD
v4twRB0VYQaD9dl4LBmZC+BBALgzBGn6Oc4WCSsGAQQB2kcPAQEHQB/G7FMHaU10
cf031erCIP4kVrwf+FhuTRAh3uDL7X/LiPUEGBYKACYWIQRaIEV8zYtT/6qUUkCI
atprSHyrbgUCafo5zgIbAgUJA8JnAACBCRCIatprSHyrbnYgBBkWCgAdFiEExPMx
6Rgnz4l8bEfvFWVUZU9KBjkFAmn6Oc4ACgkQFWVUZU9KBjnhLgEAiaC4VLnPq7F/
zlB+dF7ziR+F/OgB1glw+h9PrFzyMqYBAKRBn7vmY1bu6Y3PBmF6/7GDn3C6hDT4
q5uKE64QVrQLbtEA/AqKCepCe7jvFFZCdYtOzm7vnZJGUeeKrionBzqtSQSmAQDG
GZj8E1UHHwDCVM+4vVet/0q+U2Lgczx9nmZ2fjKlDw==
=4lgY
-----END PGP PUBLIC KEY BLOCK-----'

skip_signature_notice() {
  # Say exactly what was and was not established. The sha256 manifest came
  # down the same channel as the archive, so it proves integrity, NOT
  # publisher authenticity — do not let the output imply otherwise.
  echo "! $1" >&2
  echo "  Installed after SHA-256 verification only. The checksum manifest was" >&2
  echo "  fetched over the same channel as the archive, so this proves the file" >&2
  echo "  arrived intact — NOT that Nimbus published it." >&2
  echo "  To verify the publisher signature: scripts/release/nimbus-verify.sh --version <ver>" >&2
}

verify_signature() {
  dir="$1"; base="$2"
  # `command -v` succeeds for a broken symlink or a stub. Since signature
  # checking is best-effort, a gpg that cannot run must degrade, not abort.
  if ! command -v gpg >/dev/null 2>&1 || ! gpg --version >/dev/null 2>&1; then
    skip_signature_notice "gpg not found or not runnable — SIGNATURE NOT CHECKED."
    return 0
  fi
  if ! curl -fsSL "${base}/SHA256SUMS.asc" -o "${dir}/SHA256SUMS.asc"; then
    skip_signature_notice "SHA256SUMS.asc unavailable — SIGNATURE NOT CHECKED."
    return 0
  fi

  # A dedicated GNUPGHOME nested inside the already-tracked download dir
  # ($dir == $DOWNLOAD_DIR) — never the caller's inherited $GNUPGHOME (this
  # script never reads or sets that variable; --homedir is used instead of
  # `export GNUPGHOME` for every gpg call below). Nesting it inside
  # $DOWNLOAD_DIR means the existing `cleanup` trap removes it automatically;
  # no new tracked global or trap arm is needed. See the warning above
  # cleanup() for why an inherited GNUPGHOME must never be touched.
  sig_home="${dir}/gnupg-sig"
  mkdir -p "$sig_home"
  chmod 700 "$sig_home" 2>/dev/null || true
  # `|| true`: this pipeline sits in a NON-tested position under `set -eu` —
  # `cmd1 | cmd2` with cmd2 failing (a locked-down homedir, a gpg-agent
  # socket issue, a build that chokes on the block) would otherwise abort
  # the WHOLE script here, silently (stderr is /dev/null'd), right after the
  # user saw "sha256 verified" — the worst failure mode for a curl|sh
  # installer. Confirmed: `sh -c 'set -eu; printf "x\n" | false 2>/dev/null;
  # echo SURVIVED'` exits 1 and prints nothing. A failed import here just
  # means the VALIDSIG check below finds nothing and falls through to the
  # normal, MESSAGED "did not verify" abort.
  printf '%s\n' "$NIMBUS_SIGNING_KEY" | gpg --homedir "$sig_home" --quiet --import 2>/dev/null || true

  # VALIDSIG line layout (GPG 1.4+):
  #   [GNUPG:] VALIDSIG <signing-fp> <date> <ts> <expire> <ver> <reserved>
  #                     <pubkey-algo> <hash-algo> <sig-class> <primary-fp>
  # Field 3 is the signing SUBKEY's fingerprint; the LAST field is the
  # PRIMARY fingerprint, which is what NIMBUS_SIGNING_FPR pins. The real
  # Nimbus release key signs via a dedicated signing subkey (verified against
  # the local keyring while authoring this), so a naive
  # `grep "VALIDSIG <fpr>"` anchors field 3 and would NEVER match a genuine
  # signature — mirrors scripts/release/nimbus-verify.sh's field-extraction
  # approach (awk $NF), not a substring grep.
  verify_out="$(gpg --homedir "$sig_home" --quiet --status-fd 1 --verify "${dir}/SHA256SUMS.asc" "${dir}/SHA256SUMS" 2>/dev/null || true)"
  primary_fp="$(printf '%s\n' "$verify_out" | awk '/^\[GNUPG:\] VALIDSIG/ {print $NF; exit}')"

  if [ -n "$primary_fp" ] && [ "$primary_fp" = "$NIMBUS_SIGNING_FPR" ]; then
    # GPG emits EXPKEYSIG/REVKEYSIG ALONGSIDE VALIDSIG, not instead of it, so
    # this must be checked independently of the fingerprint match above —
    # mirrors the same expired/revoked guard scripts/release/nimbus-verify.sh
    # applies (grep -qE '\[GNUPG:\] (EXPKEYSIG|REVKEYSIG)'). NOT byte-for-byte
    # verbatim, though: that script's pattern is unanchored, while this one
    # anchors on `^` — functionally equivalent (gpg's status lines always
    # start with the literal `[GNUPG:]` token), but the two patterns differ.
    if printf '%s\n' "$verify_out" | grep -qE '^\[GNUPG:\] (EXPKEYSIG|REVKEYSIG)'; then
      echo "Error: SHA256SUMS.asc signing key is expired or revoked — refusing to install." >&2
      rm -rf "$dir"
      exit 1
    fi
    echo "✓ GPG signature verified (${NIMBUS_SIGNING_FPR})."
    return 0
  fi
  echo "Error: SHA256SUMS.asc did not verify against the pinned Nimbus key — refusing to install." >&2
  rm -rf "$dir"
  exit 1
}

# Under `curl … | sh`, stdin IS the script — a bare `read -r` would consume
# script text instead of a real answer. Read from the controlling terminal
# when one exists; otherwise refuse to prompt and require --yes.
#
# [ -r /dev/tty ] is NOT a controlling-terminal test: the device node exists
# and reads as readable under cron, systemd, and `docker run` without -t —
# it's the OPEN that fails there (ENXIO), not the readability check. A real
# open attempt is required instead — but NOT via `exec`: per POSIX, a
# redirection failure on the `exec` special builtin terminates the whole
# (non-interactive) shell unconditionally, even inside `if`/`{ }` — dash
# does this in practice, verified: `exec 3<>/dev/tty` with no controlling
# terminal kills the entire script before the intended fallback ever runs.
# A plain `printf … > /dev/tty` is an ordinary simple command, so its
# redirection failure is just that command's exit status — safe to test in
# an `if`, even under `set -e`, because it sits in a tested position.
prompt_yes_no() {
  # $1 = prompt text. Returns 0 for yes.
  if [ "$ASSUME_YES" -eq 1 ]; then return 0; fi
  reply=""
  if printf '%s' "$1" 2>/dev/null > /dev/tty; then
    read -r reply < /dev/tty 2>/dev/null || reply=""
  elif [ -t 0 ]; then
    printf '%s' "$1"
    read -r reply || reply=""
  else
    echo "Refusing to prompt with no terminal — re-run with --yes." >&2
    exit 1
  fi
  case "$reply" in y|Y|yes) return 0 ;; *) return 1 ;; esac
}

resolve_latest_tag() {
  # Follow the /releases/latest redirect. No GitHub API: unauthenticated it is
  # 60 req/hour per IP, shared across CI runners.
  effective="$(curl -fsSLI -o /dev/null -w '%{url_effective}' \
    "https://github.com/${REPO}/releases/latest")" || return 1
  printf '%s\n' "${effective##*/}"
}

detect_asset() {
  os="$(uname -s)"; arch="$(uname -m)"
  case "$os" in
    Linux)
      case "$arch" in
        x86_64|amd64) printf 'nimbus-headless-linux-amd64-v%s.tar.gz\n' "$1" ;;
        *) echo "Error: no Linux $arch build is published — build from source, or use x64 emulation" >&2; return 1 ;;
      esac ;;
    Darwin)
      case "$arch" in
        arm64) echo "nimbus-headless-macos-arm64.tar.gz" ;;
        x86_64) echo "nimbus-headless-macos-x64.tar.gz" ;;
        *) echo "Error: no macOS $arch build is published" >&2; return 1 ;;
      esac ;;
    *) echo "Error: unsupported OS: $os" >&2; return 1 ;;
  esac
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else echo "Error: neither sha256sum nor shasum found; cannot verify download" >&2; return 1
  fi
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "Error: '$1' is required to download a release. Install it, or download the tarball manually and run install.sh from inside it." >&2
    exit 1
  }
}

fetch_release() {
  FETCHED=1
  require_cmd curl
  require_cmd tar
  version="$1"
  if [ -z "$version" ]; then
    # Resolution is the one network step with no fallback, so its failure message
    # must name the escape hatch: --from-release skips resolution entirely, which
    # is what a proxied or policy-restricted machine needs.
    if ! tag="$(resolve_latest_tag)"; then
      echo "Error: could not resolve the latest release tag (network, proxy or firewall)." >&2
      echo "  Re-run with an explicit version to skip resolution:" >&2
      echo "    --from-release 2.2.0" >&2
      exit 1
    fi
    version="${tag#v}"
  else
    tag="v${version#v}"; version="${tag#v}"
  fi
  asset="$(detect_asset "$version")" || exit 1
  base="${BASE_URL:-https://github.com/${REPO}/releases/download/${tag}}"

  DOWNLOAD_DIR="$(mktemp -d)"
  echo "Downloading ${asset} (${tag})…"
  curl -fsSL "${base}/${asset}"     -o "${DOWNLOAD_DIR}/${asset}"   || { echo "Error: download failed" >&2; exit 1; }
  if [ -n "$CHECKSUMS_FILE" ]; then
    # Phase 9 slice 7b: `nimbus update` verified this copy's Ed25519 signature for this tag; a
    # second copy fetched here would be checked by nothing stronger.
    cp "$CHECKSUMS_FILE" "${DOWNLOAD_DIR}/SHA256SUMS"
  else
    curl -fsSL "${base}/SHA256SUMS"   -o "${DOWNLOAD_DIR}/SHA256SUMS" || { echo "Error: could not fetch SHA256SUMS" >&2; exit 1; }
  fi

  # awk, not grep: $asset is interpolated as a literal field match here, never
  # as a regex — the asset name has five literal dots that a BRE would treat
  # as "any character", letting an unrelated line satisfy the match. awk's
  # `==` on strings is byte-exact (case-sensitive), matching install.ps1's
  # `-ceq` twin. Counts every match instead of stopping at the first: a
  # SHA256SUMS manifest with a case-varied or outright duplicate shadow line
  # for the same filename is never legitimate, so more than one match is a
  # REJECTION here too, not first-match-wins — mirrors install.ps1's
  # `$checksumMatches.Length -ne 1` rule (an attacker who controls a
  # mirror/proxy could otherwise prepend a shadow line ahead of the genuine
  # one and have a tampered archive "verify").
  matches="$(awk -v a="$asset" '$2 == a { count++; hash = $1 } END { printf "%s %s\n", count + 0, hash }' "${DOWNLOAD_DIR}/SHA256SUMS")"
  match_count="${matches%% *}"
  expected="${matches#* }"
  actual="$(sha256_of "${DOWNLOAD_DIR}/${asset}")" || exit 1
  # The real SHA256SUMS format is "<64-hex-hash><two spaces><filename>" — also
  # mirrors install.ps1's `-notmatch '^[0-9a-f]{64}$'` hash-format guard.
  if [ "$match_count" -ne 1 ] || ! printf '%s' "$expected" | grep -qE '^[0-9a-f]{64}$' ||
    [ "$expected" != "$actual" ]; then
    echo "Error: sha256 checksum mismatch for ${asset} — refusing to install." >&2
    rm -rf "$DOWNLOAD_DIR"; exit 1
  fi
  echo "✓ sha256 verified."

  if [ -n "$CHECKSUMS_FILE" ]; then
    echo "✓ SHA256SUMS signature checked by the caller (Ed25519, ${tag})."
  else
    verify_signature "${DOWNLOAD_DIR}" "${base}"
  fi

  case "$asset" in
    *.tar.gz) tar -xzf "${DOWNLOAD_DIR}/${asset}" -C "${DOWNLOAD_DIR}" ;;
    *) echo "Error: unexpected archive type: $asset" >&2; exit 1 ;;
  esac
  SCRIPT_DIR="$DOWNLOAD_DIR"
}

# Whether a process is running the gateway this script would overwrite. Linux asks /proc for each
# process's executable, so a gateway installed anywhere else, with the same name, does not count; a
# process of another user reads as nothing, and that user's gateway is not running from this HOME.
# macOS has no /proc, and there `ps` prints the executable's whole path as `comm`.
gateway_running_from_target() {
  target_dir="$(cd "$INSTALL_DIR" 2>/dev/null && pwd -P)" || return 1
  target="${target_dir}/nimbus-gateway"
  [ -e "$target" ] || return 1
  if [ -e /proc/self/exe ]; then
    for proc_dir in /proc/[0-9]*; do
      if [ "$(readlink "${proc_dir}/exe" 2>/dev/null || true)" = "$target" ]; then return 0; fi
    done
    return 1
  fi
  ps_status=0
  ps -axo comm= 2>/dev/null | grep -qxF -e "$target" -e "${INSTALL_DIR}/nimbus-gateway" || ps_status=$?
  return "$ps_status"
}

# The macOS desktop app ships its own CLI and links ${INSTALL_DIR}/nimbus{,-gateway} into its
# bundle, so a `cp` here would write this binary INTO Nimbus.app through the link. Present: either
# link points into a .app (in any folder, even dangling), or the bundle is in /Applications or
# ~/Applications. The .pkg's preinstall (package-macos-installer.sh) runs the same test. On Linux,
# the AppImage's wrapper is present too: this install would replace it, and the next launch of the
# app would take it back.
SYSTEM_APPS_DIR="${NIMBUS_SYSTEM_APPS_DIR:-/Applications}"   # testing seam; unset in real use
DESKTOP_FOUND=""
DESKTOP_TARGET=""   # set when DESKTOP_FOUND is a wrapper: the AppImage it runs
# The Linux desktop AppImage writes ${INSTALL_DIR}/nimbus as a wrapper (not a link) whose second
# line is this marker (WRAPPER_MARKER in packages/ui/src-tauri/src/appimage_link.rs).
APPIMAGE_WRAPPER_MARKER="# nimbus-desktop-appimage-cli 1"
desktop_app_present() {
  if [ -f "${INSTALL_DIR}/nimbus" ] && [ ! -L "${INSTALL_DIR}/nimbus" ] \
    && sed -n 2p "${INSTALL_DIR}/nimbus" 2>/dev/null | grep -qxF "$APPIMAGE_WRAPPER_MARKER"; then
    DESKTOP_FOUND="${INSTALL_DIR}/nimbus"
    # The AppImage it runs: its single-quoted APPIMAGE_PATH line, with each '\'' made a '.
    DESKTOP_TARGET="$(sed -n "s/^APPIMAGE_PATH='\\(.*\\)'\$/\\1/p" "$DESKTOP_FOUND" | sed "s/'\\\\''/'/g")"
    return 0
  fi
  for name in nimbus nimbus-gateway; do
    if [ -L "${INSTALL_DIR}/${name}" ]; then
      case "$(readlink "${INSTALL_DIR}/${name}" 2>/dev/null || true)" in
        *.app/Contents/MacOS/*) DESKTOP_FOUND="${INSTALL_DIR}/${name}"; return 0 ;;
      esac
    fi
  done
  for apps in "${SYSTEM_APPS_DIR}" "${HOME}/Applications"; do
    if [ -e "${apps}/Nimbus.app/Contents/MacOS/nimbus-gateway" ]; then
      DESKTOP_FOUND="${apps}/Nimbus.app"; return 0
    fi
  done
  return 1
}

refuse_over_desktop_app() {
  echo "The Nimbus desktop app is installed and already includes the nimbus CLI. Uninstall the desktop app first if you want a CLI-only install." >&2
  echo "  Found: ${DESKTOP_FOUND}" >&2
  [ -e "${DESKTOP_TARGET:-$DESKTOP_FOUND}" ] || echo "  (it points to a missing app; remove it to continue)" >&2
  exit 1
}

# Whether rc file $1 has the PATH block's first line as a WHOLE line (at most one trailing CR).
# The desktop app's has_marker (cli_link_rc.rs) is the same rule; every writer skips such a file.
CR="$(printf '\r')"
has_path_marker() {
  grep -qxF -e "$BEGIN_MARKER" -e "${BEGIN_MARKER}${CR}" "$1" 2>/dev/null
}

# `cp` onto a running executable fails with "Text file busy", and under `set -e` that aborts the
# script with the CLI replaced and the gateway, vec0.so and the helper not. So refuse while nothing
# has changed. The gateway does not restart itself, so the user has to stop it.
refuse_if_gateway_running() {
  if gateway_running_from_target; then
    echo "Error: a Nimbus gateway is running from ${INSTALL_DIR}. Run 'nimbus stop' first, then re-run this installer. Nothing was changed." >&2
    exit 1
  fi
  return 0
}

# Locate binaries shipped beside this script.
NIMBUS_SRC="${SCRIPT_DIR}/nimbus"
GATEWAY_SRC="${SCRIPT_DIR}/nimbus-gateway"
if [ ! -x "$NIMBUS_SRC" ] || [ ! -x "$GATEWAY_SRC" ]; then
  # Fall back to bin/ subdir for tarball-style layouts.
  NIMBUS_SRC="${SCRIPT_DIR}/bin/nimbus"
  GATEWAY_SRC="${SCRIPT_DIR}/bin/nimbus-gateway"
fi

# Before any download, and on --dry-run too: the answer would be the same.
if desktop_app_present; then refuse_over_desktop_app; fi

# An explicit --from-release always forces remote mode, even when binaries
# are staged beside the script -- release.yml ships install.sh INSIDE both
# macOS tarballs alongside the binaries they unpack with, so without this a
# user who extracts 2.2.0 and runs `./install.sh --from-release 2.3.0` would
# silently install 2.2.0 instead. Mirrors install.ps1's $NeedFetch.
NEED_FETCH=0
if [ "$MODE" = "remote" ]; then
  NEED_FETCH=1
elif [ "$MODE" != "local" ] && { [ ! -x "$NIMBUS_SRC" ] || [ ! -x "$GATEWAY_SRC" ]; }; then
  NEED_FETCH=1
fi

# --dry-run must "print planned actions and exit" — touching nothing,
# including the network. Handle the remote-fetch case here, before
# fetch_release (which downloads, verifies, and extracts) ever runs.
if [ "$DRY_RUN" -eq 1 ] && [ "$NEED_FETCH" -eq 1 ]; then
  echo "About to install Nimbus (dry run):"
  if [ -n "$WANT_VERSION" ]; then
    tag="v${WANT_VERSION#v}"
    asset="$(detect_asset "${tag#v}")" || exit 1
    base="${BASE_URL:-https://github.com/${REPO}/releases/download/${tag}}"
    echo "  Would download:  ${base}/${asset}"
    echo "  Would verify against: ${base}/SHA256SUMS"
  else
    echo "  Would resolve the latest release tag from https://github.com/${REPO}/releases/latest,"
    echo "  then download and sha256-verify the matching release asset."
  fi
  echo "(--dry-run; no changes made, no network request performed)"
  exit 0
fi

# Before the download too, so a refusal costs nothing. Not on --dry-run, which only prints a plan.
[ "$DRY_RUN" -eq 1 ] || refuse_if_gateway_running

if [ "$NEED_FETCH" -eq 1 ]; then
  fetch_release "$WANT_VERSION"
  NIMBUS_SRC="${SCRIPT_DIR}/nimbus"; GATEWAY_SRC="${SCRIPT_DIR}/nimbus-gateway"
  if [ ! -x "$NIMBUS_SRC" ] || [ ! -x "$GATEWAY_SRC" ]; then
    NIMBUS_SRC="${SCRIPT_DIR}/bin/nimbus"; GATEWAY_SRC="${SCRIPT_DIR}/bin/nimbus-gateway"
  fi
fi
if [ ! -x "$NIMBUS_SRC" ] || [ ! -x "$GATEWAY_SRC" ]; then
  echo "Error: cannot locate 'nimbus' or 'nimbus-gateway' beside $0, and no release could be fetched" >&2
  exit 1
fi

# Detect rc files to update — use positional parameters to preserve paths with spaces.
# macOS: zsh is the default shell and never reads .profile, so for a zsh user (or an unset or empty
# $SHELL) .zshrc comes first, created if missing. The desktop app's rc_targets is the same rule.
set --
case "$(uname -s):${SHELL:-}" in
  Darwin:|Darwin:*/zsh) set -- "${HOME}/.zshrc" ;;
  *) [ -f "${HOME}/.zshrc" ] && set -- "$@" "${HOME}/.zshrc" ;;
esac
[ -f "${HOME}/.bash_profile" ] && set -- "$@" "${HOME}/.bash_profile"
[ -f "${HOME}/.bashrc" ] && set -- "$@" "${HOME}/.bashrc"
# If none exist, default to ~/.profile (POSIX-portable login shell file).
if [ "$#" -eq 0 ]; then
  set -- "${HOME}/.profile"
fi

cat <<EOF
About to install Nimbus:
  Binaries:  ${NIMBUS_SRC}, ${GATEWAY_SRC}
  → into:    ${INSTALL_DIR}/
  Update PATH in:
EOF
for rc in "$@"; do
  printf "    %s\n" "$rc"
done

if [ "$DRY_RUN" -eq 1 ]; then
  echo "(--dry-run; no changes made)"
  exit 0
fi

if ! prompt_yes_no "Continue? [y/N] "; then
  echo "Aborted."
  exit 1
fi

mkdir -p "$INSTALL_DIR"

# Idempotent overwrite.
if [ -e "${INSTALL_DIR}/nimbus" ] || [ -e "${INSTALL_DIR}/nimbus-gateway" ]; then
  if ! prompt_yes_no "Existing install detected at ${INSTALL_DIR}. Overwrite? [y/N] "; then
    echo "Aborted."
    exit 1
  fi
fi

# Again, because a prompt above can sit for as long as the user likes.
refuse_if_gateway_running
if desktop_app_present; then refuse_over_desktop_app; fi

# Copy beside the target, then rename over it: a rename replaces a RUNNING executable's directory
# entry (the `nimbus` that ran `nimbus update` is one), where cp onto it fails with "Text file busy"
# on Linux. The temporary copy is removed if anything fails.
install_file() {
  _tmp="$2.new.$$"
  if cp "$1" "$_tmp" && chmod "$3" "$_tmp" && mv -f "$_tmp" "$2"; then
    return 0
  fi
  rm -f "$_tmp"
  echo "Error: could not install $2" >&2
  exit 1
}

install_file "$NIMBUS_SRC" "${INSTALL_DIR}/nimbus" 755
install_file "$GATEWAY_SRC" "${INSTALL_DIR}/nimbus-gateway" 755

# sqlite-vec loadable extension. The gateway looks for it beside its own executable, so it has to
# be installed into the same directory. Optional: absent on an unsupported platform, which
# disables semantic memory and nothing else.
for cand in "${SCRIPT_DIR}/vec0.so" "${SCRIPT_DIR}/vec0.dylib" \
            "${SCRIPT_DIR}/bin/vec0.so" "${SCRIPT_DIR}/bin/vec0.dylib"; do
  if [ -f "$cand" ]; then
    install_file "$cand" "${INSTALL_DIR}/$(basename "$cand")" 644
    break
  fi
done

# The Linux sandbox helper, which enforces a connector's declared hosts. Same rule, same directory:
# the gateway looks for it beside its own executable. Absent from the macOS archives, which do not
# use it, and the loop is then a no-op.
for cand in "${SCRIPT_DIR}/nimbus-sandbox-helper" "${SCRIPT_DIR}/bin/nimbus-sandbox-helper"; do
  if [ -f "$cand" ]; then
    install_file "$cand" "${INSTALL_DIR}/nimbus-sandbox-helper" 755
    break
  fi
done

# The full SQLite build that extension needs in order to load on macOS (#1505). Same rule, same
# directory, same reason — the gateway resolves it beside its own executable — and the same
# optionality: absent, the user keeps everything except semantic search, and `nimbus doctor` says
# which. Present only in the macOS archives; the loop is a no-op elsewhere.
for cand in "${SCRIPT_DIR}/libsqlite3.dylib" "${SCRIPT_DIR}/bin/libsqlite3.dylib"; do
  if [ -f "$cand" ]; then
    install_file "$cand" "${INSTALL_DIR}/libsqlite3.dylib" 644
    break
  fi
done

# Append the marker block to each rc file that lacks it (created if missing). Idempotent: the
# block's only variable is INSTALL_DIR, which is always ${HOME}/.local/bin.
BLOCK="${BEGIN_MARKER}
export PATH=\"${INSTALL_DIR}:\$PATH\"
${END_MARKER}"

for rc in "$@"; do
  has_path_marker "$rc" && continue
  printf "\n%s\n" "$BLOCK" >> "$rc"
done

echo
echo "✓ Nimbus installed."
echo "  Open a new shell, then run: nimbus --version"

# Linux: the Gateway refuses to spawn extensions without bubblewrap. Warn now
# rather than let the first run fail with a sandbox error.
if [ "$(uname -s)" = "Linux" ] && ! command -v bwrap >/dev/null 2>&1; then
  cat <<EOF

WARNING: bubblewrap (bwrap) was not found. Nimbus will not start without it.
  Debian/Ubuntu: sudo apt install bubblewrap
  Fedora/RHEL:   sudo dnf install bubblewrap
  Arch:          sudo pacman -S bubblewrap
EOF
fi

# Remote mode's extracted tree also carries linux-postinstall.sh (the AppArmor profile
# bubblewrap needs on current Ubuntu, the same bubblewrap check). The cleanup trap deletes that tree on
# exit, so preserve a copy in the install dir. Never run it automatically —
# a curl | sh installer must not chain into another script, let alone sudo.
if [ "$FETCHED" -eq 1 ] && [ -f "${SCRIPT_DIR}/linux-postinstall.sh" ]; then
  install_file "${SCRIPT_DIR}/linux-postinstall.sh" "${INSTALL_DIR}/linux-postinstall.sh" 755
  echo
  echo "  Required on Ubuntu 23.10 and later (asks for sudo): ${INSTALL_DIR}/linux-postinstall.sh"
fi
