#!/usr/bin/env bash
# scripts/package-macos-installer.sh — build a user-scoped Nimbus .pkg (no sudo).
# Usage: package-macos-installer.sh --bin-dir <dir> --version <v> --out <path.pkg>
set -euo pipefail

BIN_DIR="" VERSION="" OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    -h|--help) echo "Usage: $0 --bin-dir <dir> --version <v> --out <path.pkg>"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
[ -n "$BIN_DIR" ] && [ -n "$VERSION" ] && [ -n "$OUT" ] || { echo "missing required arg" >&2; exit 2; }

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PV="$(printf '%s' "$VERSION" | sed -E 's/^v//; s/-.*$//')"
case "$PV" in *.*.*) ;; *) echo "invalid pkg version '$VERSION' -> '$PV'" >&2; exit 2 ;; esac

for b in nimbus nimbus-gateway; do
  [ -f "${BIN_DIR}/${b}" ] || { echo "missing ${b} in ${BIN_DIR}" >&2; exit 2; }
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
ROOT="${WORK}/root"          # payload, installed relative to ~ (install-location .local)
SCRIPTS="${WORK}/scripts"
mkdir -p "${ROOT}/nimbus/bin" "${ROOT}/bin" "$SCRIPTS"

# Real binaries -> ~/.local/nimbus/bin
install -m 0755 "${BIN_DIR}/nimbus"         "${ROOT}/nimbus/bin/nimbus"
install -m 0755 "${BIN_DIR}/nimbus-gateway" "${ROOT}/nimbus/bin/nimbus-gateway"

# sqlite-vec loadable extension, next to the gateway binary because tryLoadFromSidecar()
# resolves it from dirname(process.execPath). Optional: on a platform where bun install
# skipped the binary, semantic memory is disabled but everything else works.
if [ -f "${BIN_DIR}/vec0.dylib" ]; then
  install -m 0644 "${BIN_DIR}/vec0.dylib" "${ROOT}/nimbus/bin/vec0.dylib"
fi

# The full SQLite build the extension above needs in order to load at all (#1505). Apple's system
# SQLite has extension loading compiled out, so without this the sidecar is inert and the user has
# no vector search, no hybrid ranking and no session-memory recall unless they happen to have run
# `brew install sqlite`. Resolved from dirname(process.execPath) by
# packages/gateway/src/platform/sqlite-runtime.ts, hence the same directory as the binaries.
#
# Guarded like the sidecar rather than required: a .pkg built from a staging dir that lacks it is
# still a working Nimbus, minus semantic search — and `nimbus doctor` says so.
if [ -f "${BIN_DIR}/libsqlite3.dylib" ]; then
  install -m 0644 "${BIN_DIR}/libsqlite3.dylib" "${ROOT}/nimbus/bin/libsqlite3.dylib"
fi

# Channel-marked wrappers -> ~/.local/bin
for t in nimbus nimbus-gateway; do
  cat > "${ROOT}/bin/${t}" <<EOF
#!/bin/sh
export NIMBUS_DISTRIBUTION_CHANNEL=pkg
export NIMBUS_UPDATER_DISABLE=1
exec "\${HOME}/.local/nimbus/bin/${t}" "\$@"
EOF
  chmod 0755 "${ROOT}/bin/${t}"
done
install -m 0755 "${SCRIPT_DIR}/macos/uninstall-nimbus.sh" "${ROOT}/bin/uninstall-nimbus"

# preinstall: refuse to install over the desktop app, whose links in ~/.local/bin point into its
# bundle (the payload's wrappers would replace them). Same test and message as install.sh's
# desktop_app_present. The only enforced check: distribution.xml has no Installer JavaScript.
cat > "${SCRIPTS}/preinstall" <<'EOF'
#!/bin/sh
INSTALL_DIR="${HOME}/.local/bin"
SYSTEM_APPS_DIR="${NIMBUS_SYSTEM_APPS_DIR:-/Applications}"   # testing seam; unset in real use
found=""
for name in nimbus nimbus-gateway; do
  if [ -z "$found" ] && [ -L "${INSTALL_DIR}/${name}" ]; then
    case "$(readlink "${INSTALL_DIR}/${name}" 2>/dev/null || true)" in
      *.app/Contents/MacOS/*) found="${INSTALL_DIR}/${name}" ;;
    esac
  fi
done
for apps in "${SYSTEM_APPS_DIR}" "${HOME}/Applications"; do
  if [ -z "$found" ] && [ -e "${apps}/Nimbus.app/Contents/MacOS/nimbus-gateway" ]; then
    found="${apps}/Nimbus.app"
  fi
done
if [ -n "$found" ]; then
  echo "The Nimbus desktop app is installed and already includes the nimbus CLI. Uninstall the desktop app first if you want a CLI-only install." >&2
  echo "  Found: ${found}" >&2
  [ -e "$found" ] || echo "  (it points to a missing app; remove it to continue)" >&2
  exit 1
fi
exit 0
EOF
chmod 0755 "${SCRIPTS}/preinstall"

# postinstall: add ~/.local/bin to PATH with install.sh's marker block and macOS rc rule (.zshrc
# first, created if missing, for a zsh or unset $SHELL); a file whose line is the marker is skipped.
cat > "${SCRIPTS}/postinstall" <<'EOF'
#!/bin/sh
set -eu
INSTALL_DIR="${HOME}/.local/bin"
BEGIN_MARKER="# >>> nimbus PATH >>>"
END_MARKER="# <<< nimbus PATH <<<"
CR="$(printf '\r')"
BLOCK="${BEGIN_MARKER}
export PATH=\"${INSTALL_DIR}:\$PATH\"
${END_MARKER}"
set --
case "${SHELL:-}" in
  ""|*/zsh) set -- "${HOME}/.zshrc" ;;
  *) [ -f "${HOME}/.zshrc" ] && set -- "$@" "${HOME}/.zshrc" ;;
esac
[ -f "${HOME}/.bash_profile" ] && set -- "$@" "${HOME}/.bash_profile"
[ -f "${HOME}/.bashrc" ] && set -- "$@" "${HOME}/.bashrc"
[ "$#" -eq 0 ] && set -- "${HOME}/.profile"
for rc in "$@"; do
  grep -qxF -e "$BEGIN_MARKER" -e "${BEGIN_MARKER}${CR}" "$rc" 2>/dev/null && continue
  printf "\n%s\n" "$BLOCK" >> "$rc"
done
exit 0
EOF
chmod 0755 "${SCRIPTS}/postinstall"

mkdir -p "$(dirname "$OUT")"
COMPONENT="${WORK}/nimbus-component.pkg"
pkgbuild --root "$ROOT" --install-location ".local" --scripts "$SCRIPTS" \
  --identifier "dev.nimbus.headless" --version "$PV" "$COMPONENT"

# The component pkg already sits at ${WORK}/nimbus-component.pkg, the name the
# distribution's <pkg-ref> references; productbuild finds it via --package-path.
productbuild --distribution "${SCRIPT_DIR}/macos/distribution.xml" \
  --package-path "$WORK" "$OUT"

echo "✓ Built $OUT (version $PV)"
