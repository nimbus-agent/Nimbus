import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";

import * as cliShape from "../../packages/cli/src/update/install-shape.ts";
import * as cliSig from "../../packages/cli/src/update/release-signature.ts";
import * as gatewayMsi from "../../packages/gateway/src/platform/msi-install-marker.ts";
import { UPDATER_PUBLIC_KEY_BASE64 } from "../../packages/gateway/src/updater/public-key.ts";
import {
  SHA256SUMS_SIGNATURE_DOMAIN,
  sha256sumsSignedDigest,
  signSha256sums,
} from "./sign-sha256sums.ts";

/**
 * Phase 9 slice 7b: what the release signs, the CLI verifies. The CLI may not import the gateway or
 * the scripts, so the shared values are copies, and these tests pin each copy to its source.
 */

const SUMS = new TextEncoder().encode(`${"a".repeat(64)}  install.sh\n`);

describe("sign-sha256sums.ts and the CLI agree", () => {
  test("a signature the release writes verifies in the CLI, for that tag only", () => {
    const kp = nacl.sign.keyPair();
    const pub = Buffer.from(kp.publicKey).toString("base64");
    const sig = signSha256sums("v12.7.0", SUMS, kp.secretKey);
    expect(cliSig.verifySha256sumsSignature("v12.7.0", SUMS, sig, pub)).toBe(true);
    expect(cliSig.verifySha256sumsSignature("v12.8.0", SUMS, sig, pub)).toBe(false);
  });

  test("the domain, the digest, the updater key and the MSI marker are the same values", () => {
    expect(cliSig.SHA256SUMS_SIGNATURE_DOMAIN).toBe(SHA256SUMS_SIGNATURE_DOMAIN);
    expect(cliSig.sha256sumsSignedDigest("v1.0.0", SUMS)).toEqual(
      sha256sumsSignedDigest("v1.0.0", SUMS),
    );
    expect(cliSig.UPDATER_PUBLIC_KEY_BASE64).toBe(UPDATER_PUBLIC_KEY_BASE64);
    expect(cliShape.MSI_MARKER_KEY).toBe(gatewayMsi.MSI_MARKER_KEY);
    expect(cliShape.MSI_MARKER_VALUE).toBe(gatewayMsi.MSI_MARKER_VALUE);
  });

  test("refuses a non-tag and a wrong-size key", () => {
    const kp = nacl.sign.keyPair();
    expect(() => signSha256sums("12.7.0", SUMS, kp.secretKey)).toThrow("not a release tag");
    expect(() => signSha256sums("v12.7.0", SUMS, kp.publicKey)).toThrow("64 bytes");
  });
});

describe("the command line", () => {
  const run = (args: string[], key: string) =>
    spawnSync("bun", ["scripts/release/sign-sha256sums.ts", ...args], {
      encoding: "utf8",
      env: { ...process.env, UPDATER_SIGNING_KEY: key },
    });

  test("writes <file>.sig, and fails without the key (a release must carry it)", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-sums-sig-"));
    try {
      const file = join(dir, "SHA256SUMS");
      writeFileSync(file, SUMS);
      const kp = nacl.sign.keyPair();
      const ok = run(["--tag", "v1.2.3", file], Buffer.from(kp.secretKey).toString("base64"));
      expect(ok.status).toBe(0);
      const sig = readFileSync(`${file}.sig`, "utf8");
      expect(
        cliSig.verifySha256sumsSignature(
          "v1.2.3",
          SUMS,
          sig,
          Buffer.from(kp.publicKey).toString("base64"),
        ),
      ).toBe(true);
      expect(run(["--tag", "v1.2.3", file], "").status).toBe(1);
      expect(run([file], "x").status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
