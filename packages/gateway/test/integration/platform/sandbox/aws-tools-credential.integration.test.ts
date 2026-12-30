/** The AWS tools' children and the owner's `~/.aws` (#2738): the sandbox keeps the files from them, so the gateway asks `aws`. */
import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveAwsToolCredential } from "../../../../src/connectors/lazy-mesh/aws-tool-credential.ts";
import { buildAwsServers } from "../../../../src/connectors/lazy-mesh/connector-spawns.ts";
import { ledgerDb } from "../../../../src/connectors/lazy-mesh/testing/aws-tools.test-helpers.ts";
import {
  SANDBOX_POLICY_ENV,
  type SandboxPolicy,
} from "../../../../src/platform/sandbox/sandbox-policy.ts";
import { createMockVault } from "../../../../src/vault/mock.ts";
import { IS_CI } from "./sandbox-wrapper-spawn.diagnostics.test-helpers.ts";
import {
  childProcess,
  createWrapperTree,
  DENIED_CODE,
  IS_WIN,
  psQuote,
  READY,
  runThroughWrapper,
  UNEXPECTED_SUCCESS_CODE,
} from "./sandbox-wrapper-spawn.test-helpers.ts";

const { root, work, outside, policy } = createWrapperTree();
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const dotAws = join(outside, ".aws");
mkdirSync(dotAws);
writeFileSync(join(dotAws, "credentials"), "[dev]\naws_secret_access_key = not-a-real-one\n");

describe.skipIf(!READY && !IS_CI)("an AWS tool's child", () => {
  it("cannot read the owner's AWS files with what its own policy grants", () => {
    const servers = buildAwsServers({ variables: {}, region: "eu-west-1" }, work);
    const file = join(dotAws, "credentials");
    const body = IS_WIN
      ? `try { $null = [IO.File]::ReadAllBytes('${psQuote(file)}'); exit ${UNEXPECTED_SUCCESS_CODE} } catch { exit ${DENIED_CODE} }`
      : `try { require("fs").readFileSync(${JSON.stringify(file)}); process.exit(${UNEXPECTED_SUCCESS_CODE}); } catch { process.exit(${DENIED_CODE}); }`;
    const { argv } = childProcess(work, "read-aws", body);
    // What this suite's child itself needs to start, beside the connector's own lists.
    const base = policy();
    for (const [id, spec] of Object.entries(servers)) {
      const own = JSON.parse(spec.env[SANDBOX_POLICY_ENV] ?? "{}") as SandboxPolicy;
      const { read, write } = own.permissions.filesystem;
      const both: SandboxPolicy = {
        ...base,
        permissions: {
          network: [],
          filesystem: {
            read: [...base.permissions.filesystem.read, ...read],
            write: [...base.permissions.filesystem.write, ...write],
          },
        },
      };
      expect(runThroughWrapper(both, work, argv).status, id).toBe(DENIED_CODE);
    }
  });
});

// On Windows a stand-in would have to be a compiled program; the unit tests' seams cover it there.
describe.skipIf(IS_WIN)("the gateway's own `aws` command", () => {
  it("is run with the profile, and its answer becomes the child's credential", async () => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const said = JSON.stringify({ Version: 1, AccessKeyId: "ASIASCRIPT", SecretAccessKey: "s" });
    const script = `#!/bin/sh
case "$*" in
  "configure export-credentials --profile dev --format process") echo '${said}' ;;
  "configure get region --profile dev") echo eu-central-1 ;;
  *) exit 9 ;;
esac
`;
    writeFileSync(join(bin, "aws"), script);
    chmodSync(join(bin, "aws"), 0o755);
    const vault = createMockVault();
    await vault.set("aws.profile", "dev");
    const db = ledgerDb();
    try {
      const got = await resolveAwsToolCredential({
        vault,
        auditDb: db,
        platform: process.platform,
        // `Bun.which` alone reads the PATH this process started with, where CI has a real `aws`.
        resolveAws: () => Bun.which("aws", { PATH: bin }) ?? undefined,
      });
      if (got.kind !== "ready") throw new Error("not ready");
      expect(got.variables["AWS_ACCESS_KEY_ID"]).toBe("ASIASCRIPT");
      expect(got.region).toBe("eu-central-1");
    } finally {
      db.close();
    }
  });
});
