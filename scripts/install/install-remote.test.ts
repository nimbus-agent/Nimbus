import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isWindows,
  makeTarball,
  runInstallSh,
  SUBPROCESS_TEST_TIMEOUT_MS,
  serveFakeRelease,
  skip,
  TARBALL_NAME,
} from "./install-remote.test-helpers.ts";

/**
 * A real process whose executable is `dir/nimbus-gateway`: a copy of `sleep`, because the installer
 * compares the kernel's idea of what is running, which a script's interpreter would hide.
 */
async function startFakeGateway(dir: string) {
  const sleepBin = Bun.which("sleep");
  if (sleepBin === null) throw new Error("no sleep on PATH");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "nimbus-gateway");
  await copyFile(sleepBin, path);
  await chmod(path, 0o755);
  const proc = Bun.spawn([path, "120"], { stdout: "ignore", stderr: "ignore" });
  // Long enough to have exec'd. A copy that cannot run under this name would prove nothing below.
  await Bun.sleep(200);
  expect(proc.exitCode).toBeNull();
  return proc;
}

/** A fresh HOME and a stage directory holding install.sh and the new binaries beside it. */
async function makeLocalInstallFixture() {
  const work = realpathSync(await mkdtemp(join(tmpdir(), "nimbus-running-")));
  const home = join(work, "home");
  const stage = join(work, "stage");
  await mkdir(home, { recursive: true });
  await mkdir(stage, { recursive: true });
  for (const name of ["nimbus", "nimbus-gateway", "vec0.so", "nimbus-sandbox-helper"]) {
    await writeFile(join(stage, name), "#!/bin/sh\necho new\n");
    await chmod(join(stage, name), 0o755);
  }
  await copyFile(join("scripts", "install", "unix", "install.sh"), join(stage, "install.sh"));
  return { work, home, stage, binDir: join(home, ".local", "bin") };
}

async function runLocalInstall(stage: string, home: string) {
  const proc = Bun.spawn(["sh", join(stage, "install.sh"), "--local", "--yes"], {
    env: { ...process.env, HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

test.skipIf(isWindows)(
  "install.sh refuses while a gateway runs from its target, and changes nothing",
  async () => {
    const { work, home, stage, binDir } = await makeLocalInstallFixture();
    const gateway = await startFakeGateway(binDir);
    const cliBefore = "#!/bin/sh\necho old\n";
    await writeFile(join(binDir, "nimbus"), cliBefore);
    try {
      const { stderr, exitCode } = await runLocalInstall(stage, home);
      expect(stderr).toContain("Run 'nimbus stop' first");
      expect(stderr).not.toContain("Text file busy");
      expect(exitCode).toBe(1);
      expect(readFileSync(join(binDir, "nimbus"), "utf8")).toBe(cliBefore);
      expect(existsSync(join(binDir, "vec0.so"))).toBe(false);
      expect(existsSync(join(binDir, "nimbus-sandbox-helper"))).toBe(false);
      expect(existsSync(join(home, ".profile"))).toBe(false);

      // Once it has stopped, the same command works, so the refusal was about the running gateway.
      gateway.kill("SIGKILL");
      await gateway.exited;
      const after = await runLocalInstall(stage, home);
      expect(after.exitCode).toBe(0);
      expect(readFileSync(join(binDir, "nimbus"), "utf8")).toContain("echo new");
    } finally {
      gateway.kill("SIGKILL");
      await rm(work, { recursive: true, force: true });
    }
  },
  SUBPROCESS_TEST_TIMEOUT_MS,
);

test.skipIf(isWindows)(
  "install.sh does not mistake a gateway running from another directory for its own",
  async () => {
    const { work, home, stage, binDir } = await makeLocalInstallFixture();
    const elsewhere = await startFakeGateway(join(work, "elsewhere"));
    try {
      const { stderr, exitCode } = await runLocalInstall(stage, home);
      expect(stderr).not.toContain("nimbus stop");
      expect(exitCode).toBe(0);
      expect(readFileSync(join(binDir, "nimbus-gateway"), "utf8")).toContain("echo new");
    } finally {
      elsewhere.kill("SIGKILL");
      await rm(work, { recursive: true, force: true });
    }
  },
  SUBPROCESS_TEST_TIMEOUT_MS,
);

test.skipIf(skip)(
  "install.sh installs from a served release",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-remote-"));
    const home = join(work, "home");
    const payload = join(work, "payload");
    await mkdir(join(payload, "bin"), { recursive: true });
    await mkdir(home, { recursive: true });

    // A stand-in for the real binaries: install.sh only copies and chmods them.
    for (const name of ["nimbus", "nimbus-gateway"]) {
      const p = join(payload, "bin", name);
      await writeFile(p, "#!/bin/sh\necho 2.2.0\n");
      await chmod(p, 0o755);
    }
    const tarballName = TARBALL_NAME;
    await Bun.$`tar -czf ${join(work, tarballName)} -C ${payload} .`.quiet();

    const server = await serveFakeRelease(work, tarballName);
    try {
      const { stdout, stderr, exitCode } = await runInstallSh({
        ...process.env,
        HOME: home,
        NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
      });
      expect(stderr + stdout).not.toContain("cannot locate");
      // `not.toContain("cannot locate")` + exit 0 + the file existing are all
      // also satisfied by LOCAL mode if binaries happen to already sit beside
      // the script — this test invokes install.sh by a repo-relative path, so
      // SCRIPT_DIR resolves to the real scripts/install/unix/ (which has no
      // binaries in this repo, but the assertion must not rely on that being
      // true forever). Assert the remote path was actually taken.
      expect(stdout).toContain("Downloading");
      expect(stdout).toContain("sha256 verified");
      expect(exitCode).toBe(0);
      expect(await Bun.file(join(home, ".local", "bin", "nimbus")).exists()).toBe(true);
    } finally {
      server.stop(true);
      await rm(work, { recursive: true, force: true });
    }
  },
  SUBPROCESS_TEST_TIMEOUT_MS,
);

test.skipIf(skip)(
  "install.sh aborts on a tampered archive",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-tamper-"));
    const home = join(work, "home");
    await mkdir(home, { recursive: true });
    const tarballName = TARBALL_NAME;
    await writeFile(join(work, tarballName), "not a real tarball");

    // SHA256SUMS advertises a digest that does not match the served bytes.
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/SHA256SUMS")) {
          return new Response(`${"0".repeat(64)}  ${tarballName}\n`);
        }
        return new Response("not a real tarball");
      },
    });
    try {
      const { stderr, exitCode } = await runInstallSh({
        ...process.env,
        HOME: home,
        NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
      });
      expect(exitCode).not.toBe(0);
      // Bind to the exact message the checksum COMPARISON itself emits, not a
      // loose /checksum|sha256/i pattern — that pattern also matches unrelated
      // stderr lines ("could not fetch SHA256SUMS", "neither sha256sum nor
      // shasum found", the signature-skip notice), any of which would let this
      // test pass while the comparison never ran.
      expect(stderr).toContain("checksum mismatch");
      expect(await Bun.file(join(home, ".local", "bin", "nimbus")).exists()).toBe(false);
    } finally {
      server.stop(true);
      await rm(work, { recursive: true, force: true });
    }
  },
  SUBPROCESS_TEST_TIMEOUT_MS,
);

// N2 (final re-review): install.sh's checksum rule was harmonized to the
// stricter install.ps1 rule (exactly-one-match + `^[0-9a-f]{64}$` format
// guard, see the comment at install.sh's checksum block), but nothing here
// isolated the count half of that rule — a hash-only comparison would also
// pass this test if the count check were dropped, since first-match-wins
// would still land on a correct hash. This fixture mirrors install-remote-
// windows.test.ts's "duplicate identical checksum entry" case: TWO lines for
// the asset, byte-identical, BOTH carrying the hash of the bytes actually
// served. Only `[ "$match_count" -ne 1 ]` catches this; the final
// `$expected != $actual` hash comparison alone would accept it. Must be RED
// against a revert of install.sh's match-count check (confirmed manually)
// and GREEN with it restored.
test.skipIf(skip)(
  "install.sh rejects a duplicate identical checksum entry for the same asset (match-count regression)",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "nimbus-dup-"));
    const home = join(work, "home");
    await mkdir(home, { recursive: true });
    const tarballName = TARBALL_NAME;
    const tarballPath = await makeTarball(work, tarballName);
    const tarball = await Bun.file(tarballPath).arrayBuffer();
    const digest = new Bun.CryptoHasher("sha256").update(tarball).digest("hex");

    // Two byte-identical lines: same case-exact filename, same hash, and
    // that hash IS what was actually served. A hash-only check can never
    // reject this — only "exactly one match" can.
    const sums = `${digest}  ${tarballName}\n${digest}  ${tarballName}\n`;

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.endsWith("/SHA256SUMS")) return new Response(sums);
        if (path.endsWith(`/${tarballName}`)) return new Response(tarball);
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const { stderr, exitCode } = await runInstallSh({
        ...process.env,
        HOME: home,
        NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${server.port}`,
      });
      expect(exitCode).not.toBe(0);
      // Bind to the exact message the comparison itself emits (matches the
      // tamper test's binding above), not a loose /checksum|sha256/i pattern.
      expect(stderr).toContain("checksum mismatch");
      expect(await Bun.file(join(home, ".local", "bin", "nimbus")).exists()).toBe(false);
    } finally {
      server.stop(true);
      await rm(work, { recursive: true, force: true });
    }
  },
  SUBPROCESS_TEST_TIMEOUT_MS,
);
