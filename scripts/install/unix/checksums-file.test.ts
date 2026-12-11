import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assetNameFor, findSupportedTarget } from "../lib/release-assets.ts";

/**
 * Phase 9 slice 7b. `nimbus update` hands install.sh the SHA256SUMS it already verified
 * (`--checksums-file`), so the script must check the tarball against that file and fetch none; and
 * it replaces binaries by rename, so the running `nimbus` that launched it is no obstacle.
 */

const isWindows = process.platform === "win32";
const HOST = findSupportedTarget(process.platform, process.arch);
const VERSION = "2.2.0";
const TARBALL = HOST ? assetNameFor(HOST, VERSION) : "";
const skip = isWindows || HOST === null || !Bun.which("curl");
const TIMEOUT = 60_000;

async function fixture() {
  const work = realpathSync(await mkdtemp(join(tmpdir(), "nimbus-sumsfile-")));
  const payload = join(work, "payload");
  await mkdir(join(payload, "bin"), { recursive: true });
  for (const name of ["nimbus", "nimbus-gateway"]) {
    await writeFile(join(payload, "bin", name), "#!/bin/sh\necho new\n");
    await chmod(join(payload, "bin", name), 0o755);
  }
  const tarball = join(work, TARBALL);
  await Bun.$`tar -czf ${tarball} -C ${payload} .`.quiet();
  const bytes = await Bun.file(tarball).arrayBuffer();
  const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      asked.push(path);
      if (path.endsWith(`/${TARBALL}`)) return new Response(bytes);
      return new Response("not found", { status: 404 });
    },
  });
  const home = join(work, "home");
  await mkdir(home, { recursive: true });
  return { work, home, digest, server, asked };
}

async function run(args: string[], env: Record<string, string | undefined>) {
  const proc = Bun.spawn(["sh", "scripts/install/unix/install.sh", ...args], {
    env,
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

test.skipIf(skip)(
  "checks the tarball against the given SHA256SUMS and fetches neither SHA256SUMS nor its .asc",
  async () => {
    const f = await fixture();
    try {
      const sums = join(f.work, "SHA256SUMS");
      await writeFile(sums, `${f.digest}  ${TARBALL}\n`);
      const r = await run(["--from-release", VERSION, "--yes", "--checksums-file", sums], {
        ...process.env,
        HOME: f.home,
        NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${f.server.port}/dl`,
      });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain("checked by the caller");
      expect(f.asked.some((p) => p.endsWith("/SHA256SUMS") || p.endsWith(".asc"))).toBe(false);
      expect(readFileSync(join(f.home, ".local", "bin", "nimbus"), "utf8")).toContain("echo new");
    } finally {
      f.server.stop(true);
      await rm(f.work, { recursive: true, force: true });
    }
  },
  TIMEOUT,
);

test.skipIf(skip)(
  "refuses a tarball the given SHA256SUMS does not match, and installs nothing",
  async () => {
    const f = await fixture();
    try {
      const sums = join(f.work, "SHA256SUMS");
      await writeFile(sums, `${"0".repeat(64)}  ${TARBALL}\n`);
      const r = await run(["--from-release", VERSION, "--yes", "--checksums-file", sums], {
        ...process.env,
        HOME: f.home,
        NIMBUS_INSTALL_BASE_URL: `http://127.0.0.1:${f.server.port}/dl`,
      });
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain("checksum mismatch");
      expect(existsSync(join(f.home, ".local", "bin", "nimbus"))).toBe(false);
    } finally {
      f.server.stop(true);
      await rm(f.work, { recursive: true, force: true });
    }
  },
  TIMEOUT,
);

test.skipIf(isWindows)(
  "--checksums-file needs --from-release with a version, and a file",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "nimbus-sumsfile-args-"));
    try {
      const env = { ...process.env, HOME: home };
      expect((await run(["--checksums-file", "/nonexistent", "--yes"], env)).exitCode).toBe(2);
      expect((await run(["--from-release", "--checksums-file", "/etc/hosts"], env)).exitCode).toBe(
        2,
      );
      expect(
        (await run(["--from-release", VERSION, "--checksums-file", join(home, "absent")], env))
          .exitCode,
      ).toBe(2);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(isWindows)(
  "replaces a RUNNING nimbus by rename (no Text file busy) and leaves no .new file",
  async () => {
    const work = realpathSync(await mkdtemp(join(tmpdir(), "nimbus-running-cli-")));
    const home = join(work, "home");
    const stage = join(work, "stage");
    const binDir = join(home, ".local", "bin");
    await mkdir(stage, { recursive: true });
    await mkdir(binDir, { recursive: true });
    for (const name of ["nimbus", "nimbus-gateway"]) {
      await writeFile(join(stage, name), "#!/bin/sh\necho new\n");
      await chmod(join(stage, name), 0o755);
    }
    await copyFile(join("scripts", "install", "unix", "install.sh"), join(stage, "install.sh"));
    // A real executable running AS binDir/nimbus: a copy of bun idling. (A copy of `sleep` is not
    // reliable: a multi-call coreutils picks its applet from the executable's own name.)
    await copyFile(process.execPath, join(binDir, "nimbus"));
    await chmod(join(binDir, "nimbus"), 0o755);
    const running = Bun.spawn([join(binDir, "nimbus"), "-e", "setTimeout(() => {}, 120000)"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      await Bun.sleep(500);
      expect(running.exitCode).toBeNull();
      const proc = Bun.spawn(["sh", join(stage, "install.sh"), "--local", "--yes"], {
        env: { ...process.env, HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(stderr).not.toContain("Text file busy");
      expect(code).toBe(0);
      expect(readFileSync(join(binDir, "nimbus"), "utf8")).toContain("echo new");
      const left = await Array.fromAsync(new Bun.Glob("*.new.*").scan({ cwd: binDir }));
      expect(left).toEqual([]);
    } finally {
      running.kill("SIGKILL");
      await rm(work, { recursive: true, force: true });
    }
  },
  TIMEOUT,
);
