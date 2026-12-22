import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assetNameFor, findSupportedTarget } from "./lib/release-assets.ts";

export const isWindows = process.platform === "win32";

/**
 * The version every test here passes to `install.sh --from-release`. The
 * fixture asset name is derived from it, so the two can never drift apart.
 */
const FIXTURE_VERSION = "2.2.0";

/**
 * This host as an `InstallTarget`, or null when no build is published for it.
 * Resolved from `SUPPORTED_TARGETS` rather than by hand-listing the unsupported
 * pairs: `TARBALL_NAME` below is computed at module scope, so a target this
 * returns that `assetNameFor` then rejects throws while LOADING the file —
 * before `skip` is evaluated — turning a should-be-skip into a hard failure.
 */
const HOST_TARGET = findSupportedTarget(process.platform, process.arch);

/**
 * The asset name install.sh will ACTUALLY request on this host, derived from
 * the same `release-assets.ts` SSoT that `release-assets-drift.test.ts` pins
 * install.sh's own `detect_asset()` against.
 *
 * This was previously hardcoded to the Linux name. Because the Linux tarball
 * is the ONE asset carrying its version in the filename
 * (`nimbus-headless-linux-amd64-v2.2.0.tar.gz`) while the macOS tarballs are
 * unversioned (`nimbus-headless-macos-arm64.tar.gz`), the fixture server
 * answered 404 for the name install.sh asked for on every macOS runner — so
 * five tests in this file failed on macos-15 while passing on ubuntu, and
 * main stayed red. Deriving the name means each OS exercises its own real
 * asset name instead of Linux's.
 */
export const TARBALL_NAME = HOST_TARGET ? assetNameFor(HOST_TARGET, FIXTURE_VERSION) : "";

// A missing curl must read as SKIPPED, never as a checksum failure — the
// verify:docker image (oven/bun:1.3) ships neither curl nor wget. A host with
// no published build likewise skips rather than failing on a name it could
// never have served.
export const skip = isWindows || !Bun.which("curl") || HOST_TARGET === null;

// Same exposure as the Windows twin (install-remote-windows.test.ts): every
// test here spawns multiple subprocesses (sh/bash/curl/tar/gpg, via
// runInstallSh and/or signManifestWithUntrustedKey) and cold subprocess spawn
// on a loaded CI runner can eat into bun's 5000ms default test timeout even
// when nothing is actually hung. Give every subprocess-driven test the same
// generous headroom the Windows twin got, for the same reason — don't trim
// it back.
export const SUBPROCESS_TEST_TIMEOUT_MS = 60_000;

/** Serves a fake release: one tarball plus a matching SHA256SUMS. */
export async function serveFakeRelease(dir: string, tarballName: string) {
  const tarball = await Bun.file(join(dir, tarballName)).arrayBuffer();
  const digest = new Bun.CryptoHasher("sha256").update(tarball).digest("hex");
  const sums = `${digest}  ${tarballName}\n`;
  return Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/SHA256SUMS")) return new Response(sums);
      if (path.endsWith(`/${tarballName}`)) return new Response(tarball);
      return new Response("not found", { status: 404 });
    },
  });
}

/** Builds a stand-in nimbus/nimbus-gateway payload and tarballs it. Returns the tarball path. */
export async function makeTarball(work: string, tarballName: string): Promise<string> {
  const payload = join(work, "payload");
  await mkdir(join(payload, "bin"), { recursive: true });
  for (const name of ["nimbus", "nimbus-gateway"]) {
    const p = join(payload, "bin", name);
    await writeFile(p, "#!/bin/sh\necho 2.2.0\n");
    await chmod(p, 0o755);
  }
  const tarballPath = join(work, tarballName);
  await Bun.$`tar -czf ${tarballPath} -C ${payload} .`.quiet();
  return tarballPath;
}

/**
 * Runs install.sh as a child process. Deliberately `Bun.spawn` (async), not
 * `Bun.spawnSync`: the fake release server in this same test file runs on
 * this same Bun process's event loop, and `spawnSync` blocks that loop for
 * as long as the child runs — including while the child is waiting on an
 * HTTP response from `Bun.serve`. That is a self-deadlock (verified: the
 * child's `curl` hangs past its own `--max-time` because the JS callback
 * that would answer it never gets to run), not merely a slow test.
 */
export async function runInstallSh(env: Record<string, string | undefined>) {
  const proc = Bun.spawn(
    ["sh", "scripts/install/unix/install.sh", "--from-release", FIXTURE_VERSION, "--yes"],
    {
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}
