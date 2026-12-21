#!/usr/bin/env bash
# Fetch the AppImage build tools `tauri build` would otherwise download itself, at pinned
# versions, check each against a recorded SHA-256, and put them where its bundler looks.
#
#   fetch-appimage-tools.sh [--tools-dir <dir>] [--triple <triple>]
#
# Tauri CLI 2.12.6's bundler (crates/tauri-bundler/src/bundle/linux/appimage/linuxdeploy.rs,
# `prepare_tools`) downloads three files into its tool cache, `dirs::cache_dir()/tauri`
# (`${XDG_CACHE_HOME:-$HOME/.cache}/tauri` on Linux), with no checksum, and skips any that already
# exists:
#   - AppRun-<arch>, from tauri-apps/binary-releases' `apprun-old` release;
#   - linuxdeploy-07333c6-<arch>.AppImage, from its `linuxdeploy-07333c6` release;
#   - linuxdeploy-plugin-appimage.AppImage, from linuxdeploy-plugin-appimage's `continuous`
#     release, which is republished in place. This pins the newest fixed release instead.
# linuxdeploy and the plugin run over every file of the AppImage we publish. Its two plugin
# scripts (gtk, gstreamer) are embedded in the CLI and need nothing here.
#
# Every file is fetched fresh and replaces whatever the cache held: the bundler would use an
# existing file unchecked, and it rewrites three bytes of linuxdeploy after each run (`dd`), so a
# leftover copy can never be trusted. A digest mismatch stops the build before `tauri build` runs.
#
# A Tauri CLI upgrade that changes LINUXDEPLOY_COMMIT_HASH, a file name or a URL must update the
# table below; `scripts/desktop/fetch-appimage-tools.test.ts` pins the table to this comment.
set -euo pipefail

fail() {
  echo "fetch-appimage-tools: $*" >&2
  exit 1
}

TOOLS_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/tauri"
TRIPLE="x86_64-unknown-linux-gnu"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --tools-dir) TOOLS_DIR="${2:-}" ;;
    --triple) TRIPLE="${2:-}" ;;
    *) fail "unknown argument: $1" ;;
  esac
  [ "$#" -ge 2 ] || fail "$1 needs a value"
  shift 2
done
[ -n "$TOOLS_DIR" ] || fail "--tools-dir is empty"

# GNU coreutils' sha256sum on Linux (CI); `shasum -a 256` where only Perl's shasum exists (a stock
# macOS running the tests). Both print the hex digest first.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
  else
    fail "neither sha256sum nor shasum is installed"
  fi
}

# Only the x86_64 Linux leg builds an AppImage today; another arch needs its own digests.
case "$TRIPLE" in
  x86_64-unknown-linux-gnu) ;;
  *) fail "no pinned AppImage tools for $TRIPLE (x86_64-unknown-linux-gnu only)" ;;
esac

# <file name in the tool cache> <url> <sha-256>
TOOLS=(
  "AppRun-x86_64 https://github.com/tauri-apps/binary-releases/releases/download/apprun-old/AppRun-x86_64 f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f"
  "linuxdeploy-07333c6-x86_64.AppImage https://github.com/tauri-apps/binary-releases/releases/download/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage 36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62"
  "linuxdeploy-plugin-appimage.AppImage https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/1-alpha-20250213-1/linuxdeploy-plugin-appimage-x86_64.AppImage 992d502a248e14ab185448ddf6f6e7d25558cb84d4623c354c3af350c25fccb3"
)

mkdir -p "$TOOLS_DIR"
# The repack step globs linuxdeploy-plugin-appimage*.AppImage and wants exactly one: drop any
# other copy (an older cache's `continuous` download under another name) along with ours.
rm -f "$TOOLS_DIR"/linuxdeploy-plugin-appimage*.AppImage

for entry in "${TOOLS[@]}"; do
  read -r name url sha <<<"$entry"
  dest="$TOOLS_DIR/$name"
  part="$dest.part"
  rm -f "$part" "$dest"
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
    --retry 3 --retry-delay 5 --output "$part" "$url"
  got="$(sha256_of "$part")"
  if [ "$got" != "$sha" ]; then
    rm -f "$part"
    fail "$name: SHA-256 $got does not match the pinned $sha ($url)"
  fi
  chmod 0755 "$part"
  mv "$part" "$dest"
  echo "fetch-appimage-tools: $name ok ($sha)"
done
