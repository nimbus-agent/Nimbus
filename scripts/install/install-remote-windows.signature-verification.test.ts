import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  ASSET_NAME,
  cleanupUserPathContaining,
  createZip,
  INSTALL_PS1,
  makePayload,
  PWSH_TEST_TIMEOUT_MS,
  runInstallPs1,
  skip,
} from "./install-remote-windows.test-helpers.ts";

// The bad-signature test needs a REAL gpg to reject a bad signature with
// (rather than degrade via the best-effort skip path), so it needs its own,
// stricter guard on top of `skip`.
const skipSigCheck = skip || !Bun.which("gpg");
// gen-test-key.sh is a bash script; the untrusted-key test additionally
// needs bash on PATH (Git for Windows bundles it, same as gpg).
const skipUntrustedKeyTest = skipSigCheck || !Bun.which("bash");
// MSYS bash mishandles Windows-style backslash paths as arguments (backslash
// is a shell escape character). `toUnix` (script path) and `toMsys2` (the
// GNUPGHOME target dir, which bash's `export GNUPGHOME=...` inside
// gen-test-key.sh must also resolve correctly) mirror
// scripts/release/nimbus-verify-ps1.test.ts's identical conversions for the
// identical gen-test-key.sh call verbatim -- an already-proven-working
// pattern, not a fresh guess.
const toUnix = (p: string) => p.replaceAll("\\", "/");
const toMsys2 = (p: string) =>
  p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replaceAll("\\", "/");
const REPO_ROOT = new URL("../..", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1");
const GEN_KEY_SH = toUnix(join(REPO_ROOT, "scripts", "release", "fixtures", "gen-test-key.sh"));
const BASH_BIN = "bash";
const GPG_BIN = Bun.which("gpg") ?? "gpg";

/**
 * Signs `manifestContent` with a FRESH, throwaway key (never the pinned
 * Nimbus key) via scripts/release/fixtures/gen-test-key.sh. Returns the
 * armored detached-signature text.
 *
 * NOTE on what this does and doesn't exercise (mirrors install-remote.test.ts's
 * Unix twin): install.ps1's verification GNUPGHOME only ever imports the ONE
 * pinned key, so gpg can never find this throwaway key's public key to
 * check the signature against — it emits ERRSIG/NO_PUBKEY, never VALIDSIG.
 * That is a cryptographically well-formed OpenPGP packet gpg fully PARSED
 * but cannot verify, a different gpg code path than a garbage-bytes ".asc"
 * (NODATA: gpg can't find OpenPGP data at all). It does NOT reach the
 * primary-fingerprint comparison specifically — that branch is structurally
 * unreachable from outside, since VALIDSIG never appears for a signer gpg
 * doesn't hold the key for. Both fall through to the same "did not verify"
 * abort; this proves that fallthrough is reached from a real, parseable-but-
 * untrusted signature too, not only from bytes gpg rejects outright.
 */
async function signManifestWithUntrustedKey(
  work: string,
  manifestContent: string,
): Promise<string> {
  // Nested under `work` (not a sibling mkdtemp under the OS tmpdir) so the
  // caller's `work` cleanup also removes this throwaway, UNENCRYPTED
  // (gen-test-key.sh's `%no-protection`) private key + agent socket instead
  // of leaking it outside the tracked work tree on every test run.
  const gnupghome = join(work, "gnupg");
  // gen-test-key.sh runs under bash (MSYS on Windows). GPG_BIN below is the
  // native gpg.exe, which is ALSO MSYS2-linked on Git for Windows and reads
  // GNUPGHOME through its own POSIX path translation -- a Windows-style
  // `--homedir C:\...` argument gets misinterpreted as relative and
  // concatenated onto gpg's msys-style CWD (reproduced directly: gpg then
  // reported a keyblock resource path like
  // "/c/.../repo/C:\Users\...\nimbus-ps1-untrusted-key-XXXX/pubring.kbx").
  // Passing GNUPGHOME as an msys2-style env var (never a `--homedir` CLI
  // flag) instead is the exact pattern
  // scripts/release/nimbus-verify-ps1.test.ts already uses successfully for
  // this identical gen-test-key.sh + gpg --detach-sign combination.
  const gen = spawnSync(BASH_BIN, [GEN_KEY_SH, toMsys2(gnupghome)], { encoding: "utf8" });
  if (gen.status !== 0) throw new Error(`gen-test-key.sh failed: ${gen.stderr}`);
  const fingerprint = gen.stdout.trim();
  if (!/^[0-9A-F]{40}$/.test(fingerprint)) {
    throw new Error(`unexpected fingerprint from gen-test-key.sh: "${fingerprint}"`);
  }
  const manifestPath = join(work, "SHA256SUMS-untrusted-src");
  await writeFile(manifestPath, manifestContent);
  const ascPath = join(work, "SHA256SUMS.untrusted.asc");
  const sign = spawnSync(
    GPG_BIN,
    [
      "--batch",
      "--yes",
      "--pinentry-mode",
      "loopback",
      "--detach-sign",
      "--armor",
      "--output",
      toUnix(ascPath),
      toUnix(manifestPath),
    ],
    { encoding: "utf8", env: { ...process.env, GNUPGHOME: toMsys2(gnupghome) } },
  );
  if (sign.status !== 0) {
    throw new Error(`gpg --detach-sign (untrusted key) failed: ${sign.stderr}`);
  }
  return await Bun.file(ascPath).text();
}

test.skipIf(skipSigCheck)(
  "install.ps1 aborts and installs nothing on a bad signature (gpg present)",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-ps1-badsig-"));
    const localAppData = await mkdtemp(join(work, "lad-"));

    const payload = await makePayload("genuine-cli\n");
    const zipPath = join(work, ASSET_NAME);
    await createZip(payload, zipPath);
    const zipBytes = new Uint8Array(await Bun.file(zipPath).arrayBuffer());
    const digest = new Bun.CryptoHasher("sha256").update(zipBytes).digest("hex");
    const sums = `${digest}  ${ASSET_NAME}\n`;

    // Not a valid PGP signature at all — Test-NimbusSignature must reject
    // this, never treat an unparsable .asc as "unavailable" (that would
    // silently downgrade an abort into a skip).
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/SHA256SUMS.asc")) return new Response("this is not a signature\n");
        if (path.endsWith("/SHA256SUMS")) return new Response(sums);
        if (path.endsWith(`/${ASSET_NAME}`)) return new Response(zipBytes);
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const { stdout, stderr, exitCode } = await runInstallPs1(["-FromRelease", "2.2.0", "-Yes"], {
        ...process.env,
        LOCALAPPDATA: localAppData,
        NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
      });
      expect(exitCode).not.toBe(0);
      // This is the top-level `throw` message at the Test-NimbusSignature
      // call site (uncaught, so it lands on stderr) — Test-NimbusSignature's
      // own more detailed Write-Warning text lands on stdout instead (Write-
      // Warning is not a pipeline write, so it never risks the array-
      // coercion trap, but it also does not land on stderr under `pwsh
      // -File`; measured).
      expect(stderr).toContain("signature verification failed");
      const combined = stdout + stderr;
      expect(combined).toContain("did not verify against the pinned Nimbus key");
      // sha256 passed; only the signature failed — the abort must be reached,
      // not the checksum-mismatch path from another test in this file.
      expect(stdout).toContain("sha256 verified");
      const installed = join(localAppData, "Programs", "Nimbus", "bin", "nimbus.exe");
      expect(await Bun.file(installed).exists()).toBe(false);
    } finally {
      server.stop(true);
      await cleanupUserPathContaining(localAppData);
      await rm(work, { recursive: true, force: true });
    }
  },
  PWSH_TEST_TIMEOUT_MS,
);

test.skipIf(skipUntrustedKeyTest)(
  "install.ps1 aborts and installs nothing when signed by an UNTRUSTED key",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-ps1-untrusted-"));
    const localAppData = await mkdtemp(join(work, "lad-"));

    const payload = await makePayload("genuine-cli\n");
    const zipPath = join(work, ASSET_NAME);
    await createZip(payload, zipPath);
    const zipBytes = new Uint8Array(await Bun.file(zipPath).arrayBuffer());
    const digest = new Bun.CryptoHasher("sha256").update(zipBytes).digest("hex");
    const sums = `${digest}  ${ASSET_NAME}\n`;

    // See signManifestWithUntrustedKey's docstring for exactly what this
    // does and does not prove (mirrors the Unix twin's identical test).
    const asc = await signManifestWithUntrustedKey(work, sums);

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/SHA256SUMS.asc")) return new Response(asc);
        if (path.endsWith("/SHA256SUMS")) return new Response(sums);
        if (path.endsWith(`/${ASSET_NAME}`)) return new Response(zipBytes);
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const { stdout, stderr, exitCode } = await runInstallPs1(["-FromRelease", "2.2.0", "-Yes"], {
        ...process.env,
        LOCALAPPDATA: localAppData,
        NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
      });
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("signature verification failed");
      const combined = stdout + stderr;
      expect(combined).toContain("did not verify against the pinned Nimbus key");
      expect(stdout).toContain("sha256 verified");
      const installed = join(localAppData, "Programs", "Nimbus", "bin", "nimbus.exe");
      expect(await Bun.file(installed).exists()).toBe(false);
    } finally {
      server.stop(true);
      await cleanupUserPathContaining(localAppData);
      await rm(work, { recursive: true, force: true });
    }
  },
  PWSH_TEST_TIMEOUT_MS,
);

/**
 * Windows PowerShell 5.1 ONLY. Every other test in this file drives install.ps1
 * through `pwsh`, and this regression is INVISIBLE there: PowerShell 7 does not
 * convert a native command's stderr into an error record, so under pwsh the
 * broken and fixed scripts behave identically. Running this through `pwsh` would
 * be a test that cannot fail.
 *
 * The bug: 5.1 wraps ANY stderr output from a native command in a terminating
 * NativeCommandError while $ErrorActionPreference is "Stop" (which install.ps1
 * sets globally). Test-NimbusSignature's runnability probe, `& gpg --version`,
 * sat inside a try/catch whose catch prints "SIGNATURE NOT CHECKED" and returns
 * $true -- so a gpg that merely WARNED on stderr while exiting 0 silently
 * downgraded the whole publisher-authenticity check and let the install proceed.
 * That is a fail-OPEN, which is why it is worth a dedicated shell.
 *
 * The shim is a gpg that writes a warning to stderr and exits 0 for every
 * invocation -- exactly the shape that used to trip the conversion. Post-fix the
 * runnability probe correctly keys on the EXIT CODE, so verification proceeds,
 * finds no VALIDSIG (the shim signs nothing) and REFUSES. Pre-fix it soft-skips
 * and installs. The two outcomes are opposites, so the assertions below cannot
 * both pass by accident.
 */
const windowsPowerShell =
  process.platform === "win32"
    ? (Bun.which("powershell") ?? Bun.which("powershell.exe") ?? null)
    : null;

test.skipIf(!windowsPowerShell)(
  "install.ps1 does not soft-skip signature verification when gpg warns on stderr (PS 5.1)",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-ps51-stderr-"));
    const localAppData = await mkdtemp(join(work, "lad-"));
    const shimDir = await mkdtemp(join(work, "shim-"));
    // Exits 0 for EVERY call, so the ONLY thing that can abort the install is
    // the stderr-to-terminating-error conversion this test exists to pin.
    await writeFile(
      join(shimDir, "gpg.cmd"),
      "@echo off\r\necho gpg: WARNING: unsafe permissions on homedir 1>&2\r\nexit /b 0\r\n",
    );

    const payload = await makePayload("genuine-cli\n");
    const zipPath = join(work, ASSET_NAME);
    await createZip(payload, zipPath);
    const zipBytes = new Uint8Array(await Bun.file(zipPath).arrayBuffer());
    const digest = new Bun.CryptoHasher("sha256").update(zipBytes).digest("hex");
    const sums = `${digest}  ${ASSET_NAME}\n`;

    // Serves a SHA256SUMS.asc as well as the manifest. Without one, install.ps1
    // takes its "SHA256SUMS.asc unavailable -- SIGNATURE NOT CHECKED" branch and
    // this test would trip on that skip instead of the one it means to pin --
    // two different roads to the same string. The body's content is irrelevant:
    // the shim gpg never reads it.
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/SHA256SUMS.asc")) return new Response("this is not a signature\n");
        if (path.endsWith("/SHA256SUMS")) return new Response(sums);
        if (path.endsWith(`/${ASSET_NAME}`)) return new Response(zipBytes);
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const env = { ...process.env } as Record<string, string | undefined>;
      // Match the real key's case rather than adding a second PATH-ish key --
      // same reasoning as envWithoutGpg above.
      const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
      env[pathKey] = `${shimDir}${delimiter}${env[pathKey] ?? ""}`;
      env["LOCALAPPDATA"] = localAppData;
      env["NIMBUS_INSTALL_BASE_URL"] = `http://127.0.0.1:${server.port}`;
      // Point 5.1 at its OWN module root. An inherited PSModulePath that leads
      // with PowerShell 7's module directories shadows Windows PowerShell 5.1's
      // Microsoft.PowerShell.Utility, which makes `Get-FileHash` genuinely
      // unresolvable -- install.ps1 then aborts in Assert-NimbusCommand long
      // before it reaches any gpg call, and this test would "fail" for a reason
      // that has nothing to do with what it asserts. Reproduced directly: the
      // same probe returns MISSING with a pwsh-derived PSModulePath and FOUND
      // with this one. CI's `shell: powershell` starts from a clean environment
      // and never sees this; a test spawned from a Bun process does.
      // Read SystemRoot rather than assuming "C:\Windows": Windows is not
      // always on C:, and silently guessing the wrong module root would
      // resurrect the very "Get-FileHash is missing" confusion this line
      // exists to prevent -- as an unexplained failure instead of a clear one.
      // The variable is always set on Windows, and this test runs nowhere
      // else, so an absent one means something is wrong enough to say so.
      const systemRoot = process.env["SystemRoot"];
      if (!systemRoot) {
        throw new Error("SystemRoot is unset; cannot locate the Windows PowerShell 5.1 modules");
      }
      env["PSModulePath"] = join(systemRoot, "system32", "WindowsPowerShell", "v1.0", "Modules");

      const proc = Bun.spawn(
        [
          windowsPowerShell ?? "powershell",
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          INSTALL_PS1,
          "-FromRelease",
          "2.2.0",
          "-Yes",
        ],
        { env, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const combined = stdout + stderr;

      // The load-bearing assertion: a warning on stderr must NOT be read as
      // "gpg is not runnable".
      expect(combined).not.toContain("SIGNATURE NOT CHECKED");
      expect(combined).not.toContain("gpg is present but not runnable");
      // ...and having stayed on the real path, the unsigned manifest is refused.
      expect(combined).toContain("did not verify against the pinned Nimbus key");
      expect(exitCode).not.toBe(0);
      const installed = join(localAppData, "Programs", "Nimbus", "bin", "nimbus.exe");
      expect(await Bun.file(installed).exists()).toBe(false);
    } finally {
      server.stop(true);
      await cleanupUserPathContaining(localAppData);
      await rm(work, { recursive: true, force: true });
    }
  },
  PWSH_TEST_TIMEOUT_MS,
);
