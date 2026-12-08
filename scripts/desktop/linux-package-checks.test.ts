// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell `${VAR}` text read from the script, not JS templates.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `scripts/desktop/linux-package-checks.sh` is the one copy of the checks on a built desktop
 * .deb/.rpm/AppImage that both desktop-linux-upgrade-smoke.yml and release-desktop.yml run
 * (Phase 9 slice 3c). It needs dpkg-deb, rpm and real packages, so only CI runs it for real; here
 * its argument validation is run (it exits before touching anything) and its checks are pinned.
 */

const SCRIPT = join(import.meta.dir, "linux-package-checks.sh");
const text = readFileSync(SCRIPT, "utf8");
const bash = Bun.which("bash");
const scratch = mkdtempSync(join(tmpdir(), "nimbus-linux-package-checks-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("linux-package-checks.sh", () => {
  test.skipIf(!bash)(
    "refuses a bundle directory that does not exist, before any check",
    async () => {
      const proc = Bun.spawn(
        [
          bash ?? "bash",
          SCRIPT,
          "--bundle",
          join(scratch, "no-such-bundle"),
          "--overlay",
          join(scratch, "no-such-overlay.json"),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code).toBe(2);
      expect(out + err).toContain("--bundle");
    },
  );

  test("resolves exactly one package of each format from the bundle", () => {
    for (const glob of [
      '"$BUNDLE"/deb/*.deb',
      '"$BUNDLE"/rpm/*.rpm',
      '"$BUNDLE"/appimage/*.AppImage',
    ]) {
      expect(text).toContain(`"$(one ${glob})"`);
    }
    expect(text).toContain('if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then');
    expect(text).toContain("shopt -s nullglob");
  });

  test("the deb: name, the overlay's relations (never an empty expectation), bubblewrap", () => {
    expect(text).toContain('want "deb Package" "$(dpkg-deb -f "$DEB" Package)" nimbus');
    expect(text).toContain("for field in Conflicts Replaces Provides; do");
    expect(text).toContain(
      `exp="$(jq -er --arg k "$key" '.bundle.linux.deb[$k] | join(", ")' "$OVERLAY")" || fail`,
    );
    expect(text).toContain('[ -n "$exp" ] || fail');
    expect(text).toContain('want "deb $field" "$(dpkg-deb -f "$DEB" "$field")" "$exp"');
    expect(text).toContain('*", bubblewrap,"*)');
  });

  test("both packages are built at the overlay's version V", () => {
    // V is the overlay's own `nimbus-headless (= V)`, never an empty expectation.
    expect(text).toContain(
      `provides0="$(jq -er '.bundle.linux.deb.provides[0]' "$OVERLAY")" || fail`,
    );
    expect(text).toContain(
      `"nimbus-headless (= "*")") V="\${provides0#"nimbus-headless (= "}"; V="\${V%")"}" ;;`,
    );
    expect(text).toContain('[ -n "$V" ] || fail');
    const v = text.indexOf('[ -n "$V" ] || fail');
    const deb = text.indexOf('want "deb Version" "$(dpkg-deb -f "$DEB" Version)" "$V"');
    const rpm = text.indexOf(
      `want "rpm Version" "$(rpm -qp --qf '%{VERSION}' "$RPM")" "\${V//-/\\~}"`,
    );
    expect(deb).toBeGreaterThan(v);
    expect(rpm).toBeGreaterThan(v);
  });

  test("the rpm (owner ruling 2026-12-08): name, no Obsoletes or Conflicts, no headless Provides, bubblewrap", () => {
    expect(text).toContain(`want "rpm Name" "$(rpm -qp --qf '%{NAME}' "$RPM")" nimbus`);
    expect(text).toContain('want "rpm Obsoletes" "$(rpm -qp --obsoletes "$RPM")" ""');
    expect(text).toContain('want "rpm Conflicts" "$(rpm -qp --conflicts "$RPM")" ""');
    expect(text).toContain("if grep -q '^nimbus-headless' <<<\"$provides\"; then fail");
    expect(text).toContain("grep -qx 'bubblewrap' <<<\"$requires\" || fail");
  });

  test("a corrupt rpm payload fails loudly before the tolerated rpm2cpio exit", () => {
    const verify = text.indexOf('rpm -K --nosignature "$RPM" || fail');
    expect(verify).toBeGreaterThan(0);
    expect(verify).toBeLessThan(text.indexOf('{ rpm2cpio "$RPM" || true; }'));
  });

  test("each format carries its own channel marker", () => {
    expect(text).toContain('for pair in "appimage/squashfs-root:desktop" "deb:apt" "rpm:yum"; do');
    expect(text).toContain('marker="$work/${pair%%:*}/usr/lib/Nimbus/nimbus-channel"');
    expect(text).toContain('"$appimage" --appimage-extract');
  });
});
