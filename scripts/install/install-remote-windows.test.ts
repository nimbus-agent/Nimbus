import { expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  ASSET_NAME,
  createZip,
  makePayload,
  PWSH_TEST_TIMEOUT_MS,
  runInstallPs1,
  skip,
} from "./install-remote-windows.test-helpers.ts";

/**
 * Builds a full process environment (same shape `runInstallPs1` accepts)
 * with every PATH entry that could resolve "gpg" removed. This file's guard
 * is only `!pwsh` (no win32-only skip) — ubuntu-latest ships pwsh, so this
 * ALSO runs on the Linux `pr-quality` gate, where the PATH delimiter is `:`
 * (never hardcode `;`).
 *
 * Deliberately NOT "remove gpg's own directory (dirname) from PATH": on a
 * merged-/usr Linux distro (Debian/Ubuntu, including ubuntu-latest) `/bin`
 * is a SYMLINK to `/usr/bin`, so a gpg living in `/usr/bin` is reachable via
 * BOTH the `/usr/bin` PATH entry AND the separate `/bin` PATH entry —
 * removing only the directory the resolved path happens to report leaves
 * the alias intact and gpg still gets found. Reproduced directly (Docker
 * `oven/bun:1.3`): `readlink -f /bin/gpg` and `readlink -f /usr/bin/gpg`
 * both resolve to the identical `/usr/bin/gpg`, and with only `/usr/bin`
 * excluded, `Get-Command gpg` inside pwsh still found `/bin/gpg`.
 * Instead: for EVERY PATH segment, check whether a `gpg`/`gpg.exe` file
 * exists there, and if its REALPATH (symlinks resolved) matches the
 * REALPATH of the gpg this process itself resolved — exclude that segment.
 * This closes every alias, not just the one `dirname` happens to report.
 */
function envWithoutGpg(
  extra: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const gpgPath = Bun.which("gpg");
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  if (!gpgPath) return env;
  let gpgReal: string;
  try {
    gpgReal = realpathSync(gpgPath);
  } catch {
    gpgReal = gpgPath;
  }
  const candidateNames = process.platform === "win32" ? ["gpg.exe", "gpg"] : ["gpg"];
  const resolvesToGpg = (segment: string): boolean => {
    if (!segment) return false;
    for (const name of candidateNames) {
      const candidate = join(segment, name);
      if (!existsSync(candidate)) continue;
      try {
        if (realpathSync(candidate) === gpgReal) return true;
      } catch {
        // Unreadable/broken entry — not a match, keep scanning.
      }
    }
    return false;
  };
  // Windows env var names are case-insensitive; process.env may key this as
  // "Path" rather than "PATH" -- find whichever key is actually present so
  // we rewrite it in place instead of leaving two ambiguous PATH-ish keys.
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const filtered = (env[pathKey] ?? "").split(delimiter).filter((seg) => !resolvesToGpg(seg));
  env[pathKey] = filtered.join(delimiter);
  return env;
}

/** Serves a fixed set of bytes for the asset and a fixed SHA256SUMS body. */
function serveFakeRelease(zipBytes: Uint8Array, sums: string) {
  return Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/SHA256SUMS")) return new Response(sums);
      if (path.endsWith(`/${ASSET_NAME}`)) return new Response(zipBytes);
      return new Response("not found", { status: 404 });
    },
  });
}

test.skipIf(skip)(
  "install.ps1 installs from a served release",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-ps1-remote-"));
    const localAppData = await mkdtemp(join(work, "lad-"));

    const payload = await makePayload("genuine-cli\n");
    const zipPath = join(work, ASSET_NAME);
    await createZip(payload, zipPath);
    const zipBytes = new Uint8Array(await Bun.file(zipPath).arrayBuffer());
    const digest = new Bun.CryptoHasher("sha256").update(zipBytes).digest("hex");
    const sums = `${digest}  ${ASSET_NAME}\n`;

    const server = serveFakeRelease(zipBytes, sums);
    try {
      const { stdout, stderr, exitCode, userPath } = await runInstallPs1(
        ["-FromRelease", "2.2.0", "-Yes"],
        {
          ...process.env,
          LOCALAPPDATA: localAppData,
          NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
        },
      );
      // `not.toContain("Cannot locate")` + exit 0 + the file existing are all
      // also satisfiable by LOCAL mode if binaries happen to sit beside the
      // real scripts/install/windows/install.ps1 in this repo (they don't, but
      // the assertion must not rely on that being true forever) — assert the
      // remote path was actually taken.
      expect(stderr + stdout).not.toContain("Cannot locate");
      expect(stdout).toContain("Downloading");
      expect(stdout).toContain("sha256 verified");
      expect(exitCode).toBe(0);
      const installed = join(localAppData, "Programs", "Nimbus", "bin", "nimbus.exe");
      expect(await Bun.file(installed).exists()).toBe(true);
      if (process.platform === "win32") {
        expect(userPath).toBe(join(localAppData, "Programs", "Nimbus", "bin"));
        // The PATH of the person who runs this test stays as it was.
        const real = Bun.spawnSync(["reg", "query", "HKCU\\Environment", "/v", "Path"]);
        expect(real.stdout.toString()).not.toContain(localAppData);
      }
    } finally {
      server.stop(true);
      await rm(work, { recursive: true, force: true });
    }
  },
  PWSH_TEST_TIMEOUT_MS,
);

test.skipIf(skip || process.platform !== "win32")(
  "install.ps1 refuses beside the desktop app, before it downloads or changes anything",
  async () => {
    const localAppData = await mkdtemp(join(tmpdir(), "nimbus-ps1-desktop-"));
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requests += 1;
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const { stderr, exitCode, userPath } = await runInstallPs1(
        ["-FromRelease", "2.2.0", "-Yes"],
        {
          ...process.env,
          LOCALAPPDATA: localAppData,
          NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
        },
        { desktopApp: true },
      );
      expect(stderr).toContain("The Nimbus desktop app is installed");
      expect(exitCode).toBe(1);
      expect(requests).toBe(0);
      expect(userPath).toBe("");
      expect(existsSync(join(localAppData, "Programs"))).toBe(false);
    } finally {
      server.stop(true);
      await rm(localAppData, { recursive: true, force: true });
    }
  },
  PWSH_TEST_TIMEOUT_MS,
);

test.skipIf(skip)(
  "install.ps1 aborts on a tampered archive",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-ps1-tamper-"));
    const localAppData = await mkdtemp(join(work, "lad-"));

    const zipBytes = new TextEncoder().encode("not a real zip");
    // SHA256SUMS advertises a digest that does not match the served bytes.
    const sums = `${"0".repeat(64)}  ${ASSET_NAME}\n`;

    const server = serveFakeRelease(zipBytes, sums);
    try {
      const { stderr, exitCode } = await runInstallPs1(["-FromRelease", "2.2.0", "-Yes"], {
        ...process.env,
        LOCALAPPDATA: localAppData,
        NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
      });
      expect(exitCode).not.toBe(0);
      // Bind to the exact message the comparison itself emits, not a loose
      // /checksum|sha256/i pattern — that would also match the unrelated
      // signature-skip notice and let this test pass while the real
      // comparison never ran.
      expect(stderr).toContain("checksum mismatch");
      const installed = join(localAppData, "Programs", "Nimbus", "bin", "nimbus.exe");
      expect(await Bun.file(installed).exists()).toBe(false);
    } finally {
      server.stop(true);
      await rm(work, { recursive: true, force: true });
    }
  },
  PWSH_TEST_TIMEOUT_MS,
);

// C1 regression (review round 1): the checksum lookup used PowerShell's
// default `-eq`, which is case-INSENSITIVE for strings, combined with
// first-match-wins. A SHA256SUMS manifest with an UPPERCASE-named "shadow"
// line ahead of the genuine lowercase line let an attacker who controls a
// mirror/proxy have a tampered archive "verify" successfully. This test must
// be RED against the pre-fix `-eq`/first-match code (confirmed by stashing
// the fix and re-running — see the fix report) and GREEN only once the
// lookup is case-sensitive (`-ceq`) AND rejects anything but exactly one
// match.
test.skipIf(skip)(
  "install.ps1 rejects a case-varied shadow checksum entry (C1 regression)",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-ps1-c1-"));
    const localAppData = await mkdtemp(join(work, "lad-"));

    const tamperedPayload = await makePayload("PWNED-CLI\n");
    const tamperedZip = join(work, ASSET_NAME);
    await createZip(tamperedPayload, tamperedZip);
    const tamperedBytes = new Uint8Array(await Bun.file(tamperedZip).arrayBuffer());
    const tamperedDigest = new Bun.CryptoHasher("sha256").update(tamperedBytes).digest("hex");

    // Line 1: an UPPERCASE-named shadow entry whose hash matches the
    // TAMPERED bytes actually served (this is what a case-insensitive,
    // first-match lookup would accept). Line 2: the correctly-cased entry,
    // carrying a different ("genuine") hash that does NOT match what was
    // actually served — so a correct case-sensitive, exactly-one-match
    // lookup rejects the install.
    const sums = `${tamperedDigest}  NIMBUS-HEADLESS-WINDOWS-X64.ZIP\n${"1".repeat(64)}  ${ASSET_NAME}\n`;

    const server = serveFakeRelease(tamperedBytes, sums);
    try {
      const { stderr, exitCode } = await runInstallPs1(["-FromRelease", "2.2.0", "-Yes"], {
        ...process.env,
        LOCALAPPDATA: localAppData,
        NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
      });
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("checksum mismatch");
      const installed = join(localAppData, "Programs", "Nimbus", "bin", "nimbus.exe");
      expect(await Bun.file(installed).exists()).toBe(false);
    } finally {
      server.stop(true);
      await rm(work, { recursive: true, force: true });
    }
  },
  PWSH_TEST_TIMEOUT_MS,
);

// S11 (final fix wave): the C1 regression test above pins only the CASE-
// SENSITIVITY half of the fix (`-ceq` vs `-eq`) — its shadow line carries a
// hash that does NOT match the served bytes, so a partial revert to
// `-ceq` + first-match-wins (dropping only the `$checksumMatches.Length -ne 1`
// exactly-one-match rule) still passes it: the first (and only accepted)
// match's hash still fails the final `-ne $actual` comparison. This fixture
// isolates the Length rule on its own: TWO lines for the asset, SAME case,
// BOTH carrying the hash of the bytes actually served — first-match-wins
// would accept either one and the final hash comparison would also pass, so
// only `-ne 1` catches this. Must be RED against a stash of the Length check
// (confirmed below) and GREEN with it restored.
test.skipIf(skip)(
  "install.ps1 rejects a duplicate identical checksum entry for the same asset (Length-1 regression)",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-ps1-dup-"));
    const localAppData = await mkdtemp(join(work, "lad-"));

    const payload = await makePayload("genuine-cli\n");
    const zipPath = join(work, ASSET_NAME);
    await createZip(payload, zipPath);
    const zipBytes = new Uint8Array(await Bun.file(zipPath).arrayBuffer());
    const digest = new Bun.CryptoHasher("sha256").update(zipBytes).digest("hex");

    // Two byte-identical lines: same case-exact filename, same hash, and
    // that hash IS what was actually served. A hash-only check can never
    // reject this -- only "exactly one match" can.
    const sums = `${digest}  ${ASSET_NAME}\n${digest}  ${ASSET_NAME}\n`;

    const server = serveFakeRelease(zipBytes, sums);
    try {
      const { stderr, exitCode } = await runInstallPs1(["-FromRelease", "2.2.0", "-Yes"], {
        ...process.env,
        LOCALAPPDATA: localAppData,
        NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
      });
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("checksum mismatch");
      const installed = join(localAppData, "Programs", "Nimbus", "bin", "nimbus.exe");
      expect(await Bun.file(installed).exists()).toBe(false);
    } finally {
      server.stop(true);
      await rm(work, { recursive: true, force: true });
    }
  },
  PWSH_TEST_TIMEOUT_MS,
);

test.skipIf(skip)(
  "install.ps1 installs and prints the skip notice when gpg is absent",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-ps1-nogpg-"));
    const localAppData = await mkdtemp(join(work, "lad-"));

    const payload = await makePayload("genuine-cli\n");
    const zipPath = join(work, ASSET_NAME);
    await createZip(payload, zipPath);
    const zipBytes = new Uint8Array(await Bun.file(zipPath).arrayBuffer());
    const digest = new Bun.CryptoHasher("sha256").update(zipBytes).digest("hex");
    const sums = `${digest}  ${ASSET_NAME}\n`;

    const server = serveFakeRelease(zipBytes, sums);
    try {
      const { stdout, stderr, exitCode } = await runInstallPs1(
        ["-FromRelease", "2.2.0", "-Yes"],
        envWithoutGpg({
          LOCALAPPDATA: localAppData,
          NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
        }),
      );
      const combined = stdout + stderr;
      expect(combined).toContain("SIGNATURE NOT CHECKED");
      expect(combined).toContain("gpg not found");
      // The notice must say what WAS and was NOT established, not just fail silent.
      expect(combined).toContain("proves the file");
      expect(combined).toContain("NOT that Nimbus published it");
      // A Windows user has neither the repo nor bash: name the release asset that runs there.
      expect(combined).toContain("nimbus-verify.ps1 from the same release page");
      expect(combined).not.toContain("nimbus-verify.sh");
      expect(stdout).toContain("sha256 verified");
      expect(exitCode).toBe(0);
      const installed = join(localAppData, "Programs", "Nimbus", "bin", "nimbus.exe");
      expect(await Bun.file(installed).exists()).toBe(true);
    } finally {
      server.stop(true);
      await rm(work, { recursive: true, force: true });
    }
  },
  PWSH_TEST_TIMEOUT_MS,
);

test.skipIf(skip)(
  "install.ps1 aborts and installs nothing when the release omits the sandbox helper",
  async () => {
    // The abort path for the REQUIRED helper. Without this the check is untested in the only
    // direction that matters: makePayload always carries the helper, so every other test in this
    // file passes whether the check exists or not. What it protects against is a release artifact
    // that silently drops the helper — the resulting install looks fine and then refuses every
    // connector spawn at runtime (fail-closed, I15), which is a far worse failure to debug than
    // an install that stops and says why.
    const work = await mkdtemp(join(tmpdir(), "nimbus-ps1-nohelper-"));
    const localAppData = await mkdtemp(join(work, "lad-"));

    const payload = await makePayload("genuine-cli\n");
    await rm(join(payload, "nimbus-sandbox-helper.exe"), { force: true });
    const zipPath = join(work, ASSET_NAME);
    await createZip(payload, zipPath);
    const zipBytes = new Uint8Array(await Bun.file(zipPath).arrayBuffer());
    const digest = new Bun.CryptoHasher("sha256").update(zipBytes).digest("hex");

    const server = serveFakeRelease(zipBytes, `${digest}  ${ASSET_NAME}\n`);
    try {
      const { stdout, stderr, exitCode } = await runInstallPs1(
        ["-FromRelease", "2.2.0", "-Yes"],
        envWithoutGpg({
          LOCALAPPDATA: localAppData,
          NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
        }),
      );
      expect(exitCode).not.toBe(0);
      // The GUARD's own message, not merely the filename: with the guard deleted the install
      // dies anyway, on a Copy-Item whose error text also names the missing exe. Matching the
      // filename alone would pass on exactly the regression this test exists to catch.
      expect(stdout + stderr).toContain("Cannot locate 'nimbus-sandbox-helper.exe'");
      // Nothing partially installed: the check runs before the first Copy-Item, so a rejected
      // release must not leave a half-installed tree behind.
      const installed = join(localAppData, "Programs", "Nimbus", "bin", "nimbus.exe");
      expect(await Bun.file(installed).exists()).toBe(false);
    } finally {
      server.stop(true);
      await rm(work, { recursive: true, force: true });
    }
  },
  PWSH_TEST_TIMEOUT_MS,
);
