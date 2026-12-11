#!/usr/bin/env bash
# Phase 9 slice 3c: the checks on a built desktop .deb, .rpm and AppImage that both
# desktop-linux-upgrade-smoke.yml (every PR touching the Linux packaging) and release-desktop.yml
# (a tag's Linux leg) run, so the PR run exercises exactly what a release depends on.
#
#   linux-package-checks.sh --bundle <tauri bundle dir> --overlay <binaries/linux/packages.conf.json>
#
# <bundle dir> must hold exactly one deb/*.deb, rpm/*.rpm and appimage/*.AppImage. Read-only on the
# packages: it unpacks them into a temp dir (running the AppImage's own --appimage-extract) and
# checks
#   - each format's /usr/lib/Nimbus/nimbus-channel marker: AppImage `desktop`, deb `apt`, rpm `yum`;
#   - the deb: Package `nimbus`, Version V (the overlay's `nimbus-headless (= V)`),
#     Conflicts/Replaces/Provides equal to the overlay's, Depends has bubblewrap;
#   - the rpm: Name `nimbus`, Version V (prerelease `-` as `~`), no Obsoletes and no Conflicts
#     (owner ruling 2026-12-08: `dnf swap` is the upgrade), no nimbus-headless in Provides,
#     Requires has bubblewrap.
# Each failure prints ::error:: and exits 1; bad arguments exit 2.
set -euo pipefail
shopt -s nullglob

usage() {
  echo "linux-package-checks: $*" >&2
  echo "usage: linux-package-checks.sh --bundle <tauri bundle dir> --overlay <packages.conf.json>" >&2
  exit 2
}

fail() {
  echo "::error::linux-package-checks: $*"
  exit 1
}

# <what> <actual> <expected>
want() {
  if [ "$2" != "$3" ]; then fail "$1 is '$2', expected '$3'"; fi
  echo "ok: $1 = '$3'"
}

# Exactly one existing file matched the glob. Runs inside $(), so it reports on stderr.
one() {
  if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
    echo "::error::linux-package-checks: expected exactly one file, found: ${*:-none}" >&2
    exit 1
  fi
  printf '%s' "$1"
}

BUNDLE="" OVERLAY=""
while [ "$#" -gt 0 ]; do
  [ "$#" -ge 2 ] || usage "$1 needs a value"
  case "$1" in
    --bundle) BUNDLE="$2" ;;
    --overlay) OVERLAY="$2" ;;
    *) usage "unknown option $1" ;;
  esac
  shift 2
done
[ -d "$BUNDLE" ] || usage "--bundle '$BUNDLE' is not a directory"
[ -f "$OVERLAY" ] || usage "--overlay '$OVERLAY' is not a file"

DEB="$(one "$BUNDLE"/deb/*.deb)"
RPM="$(one "$BUNDLE"/rpm/*.rpm)"
APPIMAGE="$(one "$BUNDLE"/appimage/*.AppImage)"

# The version V the overlay was rendered at, from its `nimbus-headless (= V)` Provides: both
# packages must be built at it, or the relations and the preinst/%pre refusals name another one.
provides0="$(jq -er '.bundle.linux.deb.provides[0]' "$OVERLAY")" || fail "the overlay has no deb provides"
V=""
case "$provides0" in
  "nimbus-headless (= "*")") V="${provides0#"nimbus-headless (= "}"; V="${V%")"}" ;;
esac
[ -n "$V" ] || fail "cannot read V from the overlay's deb provides '$provides0'"

# --- deb -------------------------------------------------------------------------------------
dpkg-deb -f "$DEB"
want "deb Package" "$(dpkg-deb -f "$DEB" Package)" nimbus
want "deb Version" "$(dpkg-deb -f "$DEB" Version)" "$V"
for field in Conflicts Replaces Provides; do
  key="$(tr '[:upper:]' '[:lower:]' <<<"$field")"
  exp="$(jq -er --arg k "$key" '.bundle.linux.deb[$k] | join(", ")' "$OVERLAY")" || fail "the overlay has no deb $key"
  [ -n "$exp" ] || fail "the overlay's deb $key is empty"
  want "deb $field" "$(dpkg-deb -f "$DEB" "$field")" "$exp"
done
case ", $(dpkg-deb -f "$DEB" Depends)," in
  *", bubblewrap,"*) echo "ok: deb Depends has bubblewrap" ;;
  *) fail "the deb's Depends lacks bubblewrap" ;;
esac

# --- rpm -------------------------------------------------------------------------------------
# A corrupt payload must fail here, loudly: the rpm2cpio below ignores its own exit status.
rpm -K --nosignature "$RPM" || fail "rpm -K: the rpm's digests do not verify"
want "rpm Name" "$(rpm -qp --qf '%{NAME}' "$RPM")" nimbus
# rpm spells a prerelease with `~` (Tauri's to_rpm_version; rpmVersion in rpm-spec.ts).
want "rpm Version" "$(rpm -qp --qf '%{VERSION}' "$RPM")" "${V//-/\~}"
want "rpm Obsoletes" "$(rpm -qp --obsoletes "$RPM")" ""
want "rpm Conflicts" "$(rpm -qp --conflicts "$RPM")" ""
provides="$(rpm -qp --provides "$RPM")"
echo "rpm Provides:"
echo "$provides"
if grep -q '^nimbus-headless' <<<"$provides"; then fail "the rpm provides nimbus-headless"; fi
requires="$(rpm -qp --requires "$RPM")"
grep -qx 'bubblewrap' <<<"$requires" || fail "the rpm does not require bubblewrap"
echo "ok: rpm Requires has bubblewrap"

# --- channel markers ---------------------------------------------------------------------------
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
appimage="$(realpath -e -- "$APPIMAGE")"
chmod +x "$appimage"
mkdir -p "$work/appimage" "$work/deb" "$work/rpm"
(cd "$work/appimage" && "$appimage" --appimage-extract >/dev/null)
dpkg-deb -x "$DEB" "$work/deb"
# rpm2cpio exits 1, silently, on a Tauri-built rpm after writing the whole payload (rpm 4.18
# compares the bytes copied with the rpm's archive-size tag). `rpm -K` above verified the payload;
# cpio's own status and the marker checks below decide.
{ rpm2cpio "$RPM" || true; } | (cd "$work/rpm" && cpio -idm --quiet)
for pair in "appimage/squashfs-root:desktop" "deb:apt" "rpm:yum"; do
  marker="$work/${pair%%:*}/usr/lib/Nimbus/nimbus-channel"
  want "${pair%%:*} channel marker" "$(cat "$marker" 2>/dev/null || true)" "${pair##*:}"
done

echo "linux-package-checks: every check passed"
