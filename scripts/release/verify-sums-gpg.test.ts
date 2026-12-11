import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Phase 9 slice 7c: a publisher copies hashes out of SHA256SUMS only after this script found a
// good signature by the pinned primary key, read from a key file, never from the release.
const skip = process.platform === "win32" || !Bun.which("gpg");
const SCRIPT = "scripts/release/verify-sums-gpg.sh";
const GEN = "scripts/release/fixtures/gen-test-key.sh";

let dir = "";
let home = "";
let fpr = "";
let key = "";
function gpg(args: string[], gnupghome = home) {
  return spawnSync("gpg", ["--batch", "--yes", ...args], {
    encoding: "utf8",
    env: { ...process.env, GNUPGHOME: gnupghome },
  });
}
function run(sums: string, asc: string, extra: string[] = []) {
  return spawnSync("bash", [SCRIPT, sums, asc, "--key", key, "--fingerprint", fpr, ...extra], {
    encoding: "utf8",
  });
}

beforeAll(() => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), "nimbus-vsg-"));
  home = join(dir, "gnupg");
  fpr = spawnSync("bash", [GEN, home], { encoding: "utf8" }).stdout.trim();
  key = join(dir, "key.asc");
  writeFileSync(key, gpg(["--armor", "--export", fpr]).stdout);
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test.skipIf(skip)(
  "a signature by the pinned key passes; a changed file fails",
  () => {
    const sums = join(dir, "SHA256SUMS");
    writeFileSync(sums, `${"a".repeat(64)}  x.tar.gz\n`);
    expect(gpg(["--armor", "--detach-sign", "--output", `${sums}.asc`, sums]).status).toBe(0);
    const ok = run(sums, `${sums}.asc`);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(fpr);
    writeFileSync(sums, `${"b".repeat(64)}  x.tar.gz\n`);
    expect(run(sums, `${sums}.asc`).status).toBe(1);
  },
  60_000,
);

test.skipIf(skip)(
  "a good signature by another key fails",
  () => {
    const other = join(dir, "other");
    spawnSync("bash", [GEN, other], { encoding: "utf8" });
    const sums = join(dir, "SUMS2");
    writeFileSync(sums, "x\n");
    expect(gpg(["--armor", "--detach-sign", "--output", `${sums}.asc`, sums], other).status).toBe(
      0,
    );
    expect(run(sums, `${sums}.asc`).status).toBe(1);
  },
  60_000,
);

test("usage errors exit 2", () => {
  expect(spawnSync("bash", [SCRIPT], { encoding: "utf8" }).status).toBe(2);
  expect(
    spawnSync("bash", [SCRIPT, "/nonexistent", "/nonexistent"], { encoding: "utf8" }).status,
  ).toBe(2);
});

test("the default key is the committed one and the default fingerprint the pinned one", async () => {
  const src = await Bun.file(SCRIPT).text();
  expect(src).toContain('KEY="$HERE/../../docs/release/SIGNING-KEY.asc"');
  expect(src).toContain('PINNED_FINGERPRINT="5A20457CCD8B53FFAA945240886ADA6B487CAB6E"');
});
