import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Phase 9 slice 7a. The unsigned paths of the macOS signers run on every OS: a stub stands in for
 * `codesign` through the CODESIGN seam (scripts/sign/macos-keychain.sh) and records its arguments.
 * The signed paths need a real certificate and Apple's notary service; the dispatch-only
 * desktop-macos-signing-check.yml proves those.
 */

const NO_SECRETS = {
  APPLE_CERT_P12_BASE64: "",
  APPLE_CERT_PASSWORD: "",
  APPLE_TEAM_ID: "",
  APPLE_DEVELOPER_ID_APP: "",
  APPLE_NOTARY_ID: "",
  APPLE_NOTARY_PASSWORD: "",
};

let dir: string;
let log: string;
let stub: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-sign-bun-"));
  log = join(dir, "codesign.log");
  stub = join(dir, "codesign-stub.sh");
  writeFileSync(
    stub,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log.replaceAll("\\", "/")}"\n`,
  );
  chmodSync(stub, 0o755);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(script: string, args: string[], extra: Record<string, string> = {}) {
  return spawnSync("bash", [`scripts/sign/${script}`, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      ...NO_SECRETS,
      CODESIGN: stub.replaceAll("\\", "/"),
      ...extra,
    },
  });
}
function calls(): string[] {
  try {
    return readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}
function file(name: string): string {
  const p = join(dir, name);
  writeFileSync(p, "BIN");
  return p.replaceAll("\\", "/");
}

describe("sign-macos-bun.sh without the Developer ID secrets", () => {
  test("re-signs an executable ad hoc under its identifier, as the release did before", () => {
    const bin = file("nimbus-gateway");
    const r = run("sign-macos-bun.sh", [bin, "dev.nimbus.gateway"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("signed ad hoc");
    expect(calls()).toEqual([`--force -s - --identifier dev.nimbus.gateway ${bin}`]);
  });

  test("leaves a dylib as built", () => {
    const lib = file("vec0.dylib");
    const r = run("sign-macos-bun.sh", ["--dylib", lib]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("signing skipped");
    expect(calls()).toEqual([]);
  });

  test("refuses a missing identifier, a missing file and a bare --dylib", () => {
    expect(run("sign-macos-bun.sh", [file("nimbus")]).status).not.toBe(0);
    expect(run("sign-macos-bun.sh", [join(dir, "absent"), "dev.nimbus.cli"]).status).not.toBe(0);
    expect(run("sign-macos-bun.sh", ["--dylib"]).status).not.toBe(0);
    expect(calls()).toEqual([]);
  });
});

describe("sign-macos-app.sh and sign-macos-desktop.sh without the secrets", () => {
  function app(): string {
    const a = join(dir, "Nimbus.app");
    mkdirSync(join(a, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(a, "Contents", "MacOS", "nimbus-desktop"), "BIN");
    return a.replaceAll("\\", "/");
  }

  test("the app signer changes nothing and exits 0", () => {
    const r = run("sign-macos-app.sh", [app()]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("signing skipped");
    expect(calls()).toEqual([]);
  });

  test("the app signer refuses a folder that is not an app bundle", () => {
    expect(run("sign-macos-app.sh", [dir.replaceAll("\\", "/")]).status).not.toBe(0);
    expect(run("sign-macos-app.sh", []).status).not.toBe(0);
  });

  test("the desktop signer skips and writes no notarization marker", () => {
    const marker = join(dir, "notarized", "macos-arm64");
    const r = run("sign-macos-desktop.sh", [
      "--bundle",
      dir.replaceAll("\\", "/"),
      "--marker",
      marker.replaceAll("\\", "/"),
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("signing skipped");
    expect(() => readFileSync(marker)).toThrow();
    expect(calls()).toEqual([]);
  });

  test("the desktop signer refuses a certificate without the notary secrets", () => {
    const r = run(
      "sign-macos-desktop.sh",
      ["--bundle", dir.replaceAll("\\", "/"), "--marker", join(dir, "m").replaceAll("\\", "/")],
      { APPLE_CERT_P12_BASE64: "eA==", APPLE_TEAM_ID: "TEAM" },
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("refusing to publish a signed, un-notarized app");
    expect(calls()).toEqual([]);
  });

  test("the desktop signer refuses an unknown option and a missing value", () => {
    expect(run("sign-macos-desktop.sh", ["--bogus", "x"]).status).toBe(2);
    expect(run("sign-macos-desktop.sh", ["--bundle"]).status).toBe(2);
    expect(run("sign-macos-desktop.sh", []).status).toBe(2);
  });
});

describe("the entitlements are the five Bun's codesign guide gives", () => {
  test("JIT, unsigned executable memory, page protection, dyld environment, library validation", () => {
    const plist = readFileSync(join("scripts", "sign", "macos-bun.entitlements"), "utf8");
    const keys = [...plist.matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map((m) => m[1]).sort();
    expect(keys).toEqual([
      "com.apple.security.cs.allow-dyld-environment-variables",
      "com.apple.security.cs.allow-jit",
      "com.apple.security.cs.allow-unsigned-executable-memory",
      "com.apple.security.cs.disable-executable-page-protection",
      "com.apple.security.cs.disable-library-validation",
    ]);
  });
});

describe("a partial Developer ID set fails every macOS signer instead of skipping", () => {
  for (const extra of [{ APPLE_CERT_P12_BASE64: "cert" }, { APPLE_TEAM_ID: "TEAM" }]) {
    test(`sign-macos-bun.sh, sign-macos.sh and sign-macos-desktop.sh refuse ${Object.keys(extra)[0]} alone`, () => {
      const bin = file("nimbus");
      for (const [script, args] of [
        ["sign-macos-bun.sh", [bin, "dev.nimbus.cli"]],
        ["sign-macos.sh", [file("a.pkg")]],
        ["sign-macos-desktop.sh", ["--bundle", file("b"), "--marker", file("m")]],
      ] as const) {
        const r = run(script, [...args], extra);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("must be set together");
      }
      expect(calls()).toEqual([]);
    });
  }

  test("sign-macos.sh refuses a certificate without the notary secrets, before signing anything", () => {
    const r = run("sign-macos.sh", [file("c.pkg")], {
      APPLE_CERT_P12_BASE64: "cert",
      APPLE_TEAM_ID: "TEAM",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refusing to sign without notarizing");
    expect(calls()).toEqual([]);
  });
});
