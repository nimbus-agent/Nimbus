#!/bin/sh
# scripts/macos/uninstall-nimbus.sh — installed to ~/.local/bin/uninstall-nimbus.
# Removes Nimbus binaries, wrappers, PATH markers, and the pkg receipt. No sudo.
set -eu

INSTALL_DIR="${HOME}/.local/bin"
LIB_DIR="${HOME}/.local/nimbus"
BEGIN_MARKER="# >>> nimbus PATH >>>"
END_MARKER="# <<< nimbus PATH <<<"

# A link into an app bundle is the desktop app's CLI (it replaced this install's wrappers): keep it,
# and keep the PATH block it relies on. install.sh's desktop_app_present uses the same test.
kept=0
for name in nimbus nimbus-gateway; do
  p="${INSTALL_DIR}/${name}"
  if [ -L "$p" ]; then
    case "$(readlink "$p" 2>/dev/null || true)" in
      *.app/Contents/MacOS/*)
        kept=1
        echo "Left ${p}: it links into the Nimbus desktop app."
        continue
        ;;
    esac
  fi
  rm -f "$p"
done
rm -f "${INSTALL_DIR}/uninstall-nimbus"
rm -rf "${LIB_DIR}"

if [ "$kept" -eq 1 ]; then
  echo "Left the PATH block in your shell rc files: the desktop app's nimbus uses it."
else
  for rc in "${HOME}/.zshrc" "${HOME}/.bash_profile" "${HOME}/.bashrc" "${HOME}/.profile"; do
    [ -f "$rc" ] || continue
    if grep -qF "$BEGIN_MARKER" "$rc" 2>/dev/null && grep -qF "$END_MARKER" "$rc" 2>/dev/null; then
      # Lines compare without one trailing CR, so a CRLF file's block is removed too.
      awk -v b="$BEGIN_MARKER" -v e="$END_MARKER" '
        {l=$0; sub(/\r$/,"",l)}
        l==b {skip=1; next}
        skip && l==e {skip=0; next}
        !skip {print}
      ' "$rc" > "${rc}.tmp.nimbus" && mv "${rc}.tmp.nimbus" "$rc"
    fi
  done
fi

# Forget the pkg receipt so a reinstall is clean, on every volume that may hold it: a user-domain
# install records it under $HOME, a system-domain one under /. Each attempt is independent; one
# that needs root fails quietly and never prompts.
pkgutil --volume "$HOME" --forget dev.nimbus.headless >/dev/null 2>&1 || true
pkgutil --forget dev.nimbus.headless >/dev/null 2>&1 || true

echo "✓ Nimbus uninstalled."
