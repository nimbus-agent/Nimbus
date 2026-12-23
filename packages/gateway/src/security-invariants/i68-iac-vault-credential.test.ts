import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeConnectorSecret } from "../connectors/connector-vault.ts";
import type { IacAwsJit } from "../connectors/lazy-mesh/iac-runner/iac-aws-credentials.ts";
import { IAC_RUNNER_REFUSALS, type IacRunnerDeps } from "../connectors/lazy-mesh/iac-runner.ts";
import { setupIacRunnerTests } from "../connectors/lazy-mesh/testing/iac-runner.test-helpers.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { SpawnCaptureResult } from "../platform/spawn-capture.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";

// I68 with HashiCorp Vault as the source, through the real runner: no child holds the HashiCorp token or a stored AWS key,
// and the credential made for a child is given back once that child is gone, on every way out.

const T = setupIacRunnerTests();
const TOKEN = "hvs.token-sentinel";
const STORED = ["AKIASTOREDSENTINEL", "stored-secret-sentinel"] as const;
const PATH = "aws/creds/deploy";
const LEASES = join(T.iacRoot, "jit-leases.json");
const cfnRead = { stackName: "web" };

let db: Database;
let vault: NimbusVault;
let made: number;
let revoked: string[];

beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("hashicorp_vault.token", TOKEN);
  await writeConnectorSecret(vault, "aws", "default_region", "eu-west-1");
  made = 0;
  revoked = [];
  rmSync(LEASES, { force: true });
});
afterEach(() => db.close());

const ok = (stdout = ""): SpawnCaptureResult => ({ ok: true, stdout, stderr: "", code: 0 });

function make(
  over: Partial<IacRunnerDeps> = {},
  revoke: () => Promise<void> = async () => undefined,
) {
  const awsJit: IacAwsJit = {
    source: { kind: "vault", path: PATH, addr: "https://vault.example.com:8200" },
    db,
    wait: async () => undefined,
    run: async (argv: readonly string[]) => {
      if (argv[1] === "lease") {
        await revoke();
        revoked.push(String(argv[4]));
        return ok();
      }
      made += 1;
      const data = {
        access_key: `AKIANEW${String(made)}`,
        secret_key: "new-secret",
        session_token: null,
      };
      return ok(
        JSON.stringify({ lease_id: `${PATH}/${String(made)}`, lease_duration: 3600, data }),
      );
    },
  };
  return T.runner("answer", {
    grants: () => ({ workdirs: [T.work], clouds: ["aws"], regions: ["eu-west-1"], net: [] }),
    vault,
    awsJit,
    resolveBinary: (name) => `/opt/bin/${name}`,
    ...over,
  });
}
const left = (): unknown[] =>
  existsSync(LEASES) ? (JSON.parse(readFileSync(LEASES, "utf8")) as unknown[]) : [];

describe("I68 - a credential from HashiCorp Vault for each infrastructure child", () => {
  test("each child has its own, none holds a stored key or the token, and each is given back", async () => {
    await writeConnectorSecret(vault, "aws", "access_key_id", STORED[0]);
    await writeConnectorSecret(vault, "aws", "secret_access_key", STORED[1]);
    const { r, children } = make();
    const run = await T.openRun(r);
    await r.execute("iac_terraform_plan", T.PLAN_INPUT);
    run.release();
    await r.execute("iac_cloudformation_stack_get", cfnRead);
    await r.stop();
    expect(children.map((c) => c.spec.env["AWS_ACCESS_KEY_ID"])).toEqual(["AKIANEW1", "AKIANEW2"]);
    for (const c of children) {
      for (const secret of [TOKEN, ...STORED]) {
        expect(JSON.stringify(c.spec)).not.toContain(secret);
      }
    }
    expect(revoked.toSorted()).toEqual([`${PATH}/1`, `${PATH}/2`]);
    expect(left()).toEqual([]);
  });

  test("no AWS key needs to be stored, and the approval names the source", async () => {
    const { r } = make();
    expect((await r.preflight("iac_cloudformation_deploy", {})).ok).toBe(true);
    expect(r.awsCredentialNote()).toBe(
      `temporary, from HashiCorp Vault ${PATH} at vault.example.com:8200`,
    );
    await vault.delete("hashicorp_vault.token");
    const refused = { ok: false as const, reason: IAC_RUNNER_REFUSALS.hcvNoToken as string };
    expect(await r.preflight("iac_cloudformation_deploy", {})).toEqual(refused);
    expect(await r.preflight("iac_terraform_apply", T.PLAN_INPUT)).toEqual(refused);
  });

  test("the approval says when an earlier run's credential could not be given back", async () => {
    const { r } = make({}, async () => {
      throw new Error("no");
    });
    await r.execute("iac_cloudformation_stack_get", cfnRead);
    await r.stop();
    expect(r.awsCredentialNote()).toEndWith("; not yet revoked from earlier runs: 1");
  });

  test("it is given back when no child starts", async () => {
    const broken: string[] = [];
    broken[Symbol.iterator] = () => {
      throw new Error("no profile");
    };
    const spawnChild = () => {
      throw new Error("no spawn");
    };
    for (const over of [{ extraReadPaths: broken }, { spawnChild }]) {
      revoked = [];
      const { r } = make(over);
      const run = await T.openRun(r);
      await expect(r.execute("iac_terraform_plan", T.PLAN_INPUT)).rejects.toThrow("no ");
      run.release();
      await expect(r.execute("iac_cloudformation_stack_get", cfnRead)).rejects.toThrow("no ");
      await r.stop();
      expect(revoked).toHaveLength(2);
      expect(left()).toEqual([]);
    }
  });

  test("a slow revocation delays neither the plan nor the directory", async () => {
    let finish = (): void => undefined;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { r } = make({ exitWaitMs: 500 }, () => slow);
    const run = await T.openRun(r);
    await r.execute("iac_terraform_plan", T.PLAN_INPUT);
    run.release();
    (await T.openRun(r)).release();
    expect(revoked).toEqual([]);
    expect(left()).toHaveLength(1);
    finish();
    await r.stop();
    expect(revoked).toHaveLength(1);
  });
});
