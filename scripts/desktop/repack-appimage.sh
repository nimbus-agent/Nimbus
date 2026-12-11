#!/usr/bin/env bash
# Put the staged gateway, CLI and sandbox helper back into the desktop AppImage, unchanged.
#
#   repack-appimage.sh --bundle <target/<triple>/release/bundle> --staged <src-tauri/binaries> --triple <triple> [--plugin <linuxdeploy-plugin-appimage>]
#
# Why: `tauri build` makes the AppImage with linuxdeploy, which runs `patchelf --set-rpath` on every
# ELF in usr/bin (NO_STRIP only stops the strip). A Bun-compiled binary keeps its program in a
# `.bun` section, and patchelf's rewrite leaves one that segfaults on start (patchelf 0.18 and Bun
# 1.4, reproduced). linuxdeploy has no switch to leave one executable alone, so this extracts the
# AppImage, copies the staged binaries over the patched ones and packs the same AppDir again with
# linuxdeploy-plugin-appimage, the packer `tauri build` itself used (it packs, it patches nothing).
# The app's own binary keeps the rpath linuxdeploy gave it. The result replaces the AppImage in
# place, under the same name, before anything checks or signs it.
#
# Afterwards it extracts the new AppImage, checks each binary is byte-identical to its staged copy
# and runs the bundled CLI's `--version`, so a repack that changed nothing, or broke the image, fails
# here.
set -euo pipefail

STEMS=(nimbus-gateway nimbus nimbus-sandbox-helper)

fail() {
  echo "::error::repack-appimage: $*" >&2
  exit 1
}

BUNDLE="" STAGED="" TRIPLE="" PLUGIN=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --bundle) BUNDLE="${2:-}" ;;
    --staged) STAGED="${2:-}" ;;
    --triple) TRIPLE="${2:-}" ;;
    --plugin) PLUGIN="${2:-}" ;;
    *) fail "unknown argument $1" ;;
  esac
  shift 2 || fail "$1 needs a value"
done
[ -n "$BUNDLE" ] && [ -n "$STAGED" ] && [ -n "$TRIPLE" ] || fail "--bundle, --staged and --triple are required"

shopt -s nullglob
appimages=("$BUNDLE"/appimage/*.AppImage)
[ "${#appimages[@]}" -eq 1 ] || fail "expected one .AppImage under $BUNDLE/appimage, found ${#appimages[@]}"
appimage="$(realpath "${appimages[0]}")"

if [ -z "$PLUGIN" ]; then
  # Where `tauri build` keeps the tools it downloads (dirs::cache_dir()/tauri).
  plugins=("${XDG_CACHE_HOME:-$HOME/.cache}"/tauri/linuxdeploy-plugin-appimage*.AppImage)
  [ "${#plugins[@]}" -eq 1 ] || fail "expected the linuxdeploy-plugin-appimage tauri build used under ${XDG_CACHE_HOME:-$HOME/.cache}/tauri, found ${#plugins[@]}"
  PLUGIN="${plugins[0]}"
fi
[ -f "$PLUGIN" ] || fail "no packer at $PLUGIN"
PLUGIN="$(realpath "$PLUGIN")"
chmod +x "$PLUGIN" "$appimage"

staged_of() { printf '%s/%s-%s' "$STAGED" "$1" "$TRIPLE"; }
for stem in "${STEMS[@]}"; do
  [ -f "$(staged_of "$stem")" ] || fail "no staged $(staged_of "$stem")"
done

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# Runs without FUSE (GitHub runners and containers have none).
export APPIMAGE_EXTRACT_AND_RUN=1

(cd "$work" && "$appimage" --appimage-extract >/dev/null)
appdir="$work/squashfs-root"
[ -x "$appdir/AppRun" ] || fail "the extracted AppImage has no AppRun"
for stem in "${STEMS[@]}"; do
  [ -f "$appdir/usr/bin/$stem" ] || fail "the AppImage has no usr/bin/$stem"
  install -m 0755 "$(staged_of "$stem")" "$appdir/usr/bin/$stem"
done
# --appimage-extract leaves directories 0700, and appimagetool refuses an AppDir other users
# could not read (as they could the one tauri build packed).
chmod -R a+rX "$appdir"

name="$(basename "$appimage")"
(cd "$work" && ARCH=x86_64 LDAI_OUTPUT="$name" OUTPUT="$name" "$PLUGIN" --appdir "$appdir" >/dev/null)
[ -s "$work/$name" ] || fail "the packer wrote no $name"
install -m 0755 "$work/$name" "$appimage"
echo "repacked $appimage with the staged ${STEMS[*]}"

check="$work/check"
mkdir -p "$check"
(cd "$check" && "$appimage" --appimage-extract >/dev/null)
for stem in "${STEMS[@]}"; do
  cmp "$check/squashfs-root/usr/bin/$stem" "$(staged_of "$stem")" ||
    fail "usr/bin/$stem in the repacked AppImage is not the staged binary"
  echo "identical: usr/bin/$stem"
done
version="$("$check/squashfs-root/usr/bin/nimbus" --version)" || fail "the bundled CLI does not run"
echo "the bundled CLI runs: $version"
