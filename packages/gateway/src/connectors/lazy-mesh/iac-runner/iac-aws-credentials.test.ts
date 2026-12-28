import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IacAwsSource } from "../../../config/iac-aws-source.ts";
import { LocalIndex } from "../../../index/local-index.ts";
import type { SpawnCaptureResult } from "../../../platform/spawn-capture.ts";
import { createMockVault } from "../../../vault/mock.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { IacAwsCredentials, type IacAwsCredentialsDeps } from "./iac-aws-credentials.ts";
import type { IacBinary } from "./iac-install-reads.ts";
import { IAC_RUNNER_REFUSALS } from "./iac-refusals.ts";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const CALL = { toolId: "iac_terraform_plan", budgetMs: 60_000 };
const ROLE: IacAwsSource = { kind: "role", arn: "arn:aws:iam::123456789012:role/deploy" };
const HCV: IacAwsSource = {
  kind: "vault",
  path: "aws/creds/deploy",
  addr: "https://vault.example.com:8200",
};

let dir: string;
let db: Database;
let vault: NimbusVault;
let commands: number;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-iac-creds-"));
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  vault = createMockVault();
  await vault.set("aws.access_key_id", "AKIASTORED");
  await vault.set("aws.secret_access_key", "stored-secret");
  await vault.set("aws.default_region", "eu-west-1");
  await vault.set("hashicorp_vault.token", "hvs.token");
  commands = 0;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function make(
  source: IacAwsSource,
  over: {
    readonly regions?: readonly string[];
    readonly resolve?: (name: IacBinary) => string | undefined;
    readonly run?: () => Promise<SpawnCaptureResult>;
  } = {},
): IacAwsCredentials {
  const deps: IacAwsCredentialsDeps = {
    vault,
    platform: "linux",
    jit: {
      source,
      db,
      now: () => NOW,
      wait: async () => undefined,
      run:
        over.run ??
        (async () => {
          commands += 1;
          return { ok: false, stdout: "", stderr: "", code: 1 };
        }),
    },
    iacRoot: dir,
    grants: () => ({ workdirs: [], clouds: ["aws"], regions: over.regions ?? [], net: [] }),
    resolve: over.resolve ?? ((name) => `/opt/bin/${name}`),
    mayHaveOrphans: () => false,
  };
  return new IacAwsCredentials(deps);
}

/** Nothing was asked of anyone: no command ran and no egress row was written. */
function askedNobody(): void {
  expect(commands).toBe(0);
  expect(db.query("SELECT COUNT(*) AS n FROM egress_ledger").get()).toEqual({ n: 0 });
}

const failure = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => "no error",
    (e: unknown) => (e as Error).message,
  );

describe("a role that cannot be assumed refuses before anything is asked", () => {
  test("no stored credential", async () => {
    await vault.delete("aws.secret_access_key");
    const creds = make(ROLE);
    expect(await creds.refusal("eu-west-1")).toBe(IAC_RUNNER_REFUSALS.noCredential);
    expect(await failure(creds.forRun({ ...CALL, region: "eu-west-1" }))).toBe(
      IAC_RUNNER_REFUSALS.noCredential,
    );
    askedNobody();
  });

  test("no region, or one of another partition than the role", async () => {
    const creds = make(ROLE);
    for (const region of ["", "cn-north-1"]) {
      expect(await creds.refusal(region), region).toBe(IAC_RUNNER_REFUSALS.jitNoRegion);
      expect(await failure(creds.forRun({ ...CALL, region })), region).toBe(
        IAC_RUNNER_REFUSALS.jitNoRegion,
      );
    }
    askedNobody();
  });

  test("no aws command", async () => {
    const creds = make(ROLE, { resolve: () => undefined });
    expect(await creds.refusal("eu-west-1")).toBe(IAC_RUNNER_REFUSALS.jitNoCli);
    expect(await failure(creds.forRun({ ...CALL, region: "eu-west-1" }))).toBe(
      IAC_RUNNER_REFUSALS.jitNoCli,
    );
    askedNobody();
  });

  test("a run longer than any session can last", async () => {
    const call = { ...CALL, budgetMs: 13 * 3_600_000, region: "eu-west-1" };
    expect(await failure(make(ROLE).forRun(call))).toBe(IAC_RUNNER_REFUSALS.jitTooLong);
    askedNobody();
  });
});

describe("a source that cannot be used never falls back to the stored key", () => {
  test("an invalid setting refuses the preflight and the run", async () => {
    const creds = make({ kind: "invalid" } as IacAwsSource);
    expect(await creds.refusal("eu-west-1")).toBe(IAC_RUNNER_REFUSALS.jitInvalidSource);
    expect(await failure(creds.forRun(CALL))).toBe(IAC_RUNNER_REFUSALS.jitInvalidSource);
    askedNobody();
  });

  test("once a stop has begun the preflight says so", async () => {
    const creds = make(ROLE);
    creds.beginStop();
    expect(await creds.refusal("eu-west-1")).toBe(IAC_RUNNER_REFUSALS.stopping);
  });
});

describe("the region a HashiCorp Vault credential is for", () => {
  beforeEach(async () => {
    await vault.delete("aws.default_region");
  });

  test("with none stored, the one approved region is used", async () => {
    const lease = {
      lease_id: "aws/creds/deploy/abc",
      lease_duration: 3600,
      data: { access_key: "AKIANEW", secret_key: "new-secret", session_token: "tok" },
    };
    const creds = make(HCV, {
      regions: ["eu-west-1"],
      run: async () => ({ ok: true, stdout: JSON.stringify(lease), stderr: "", code: 0 }),
    });
    expect(await creds.refusal()).toBeUndefined();
    expect((await creds.forRun(CALL))?.env["AWS_REGION"]).toBe("eu-west-1");
  });

  test("with none stored, neither of two approved regions is picked", async () => {
    const creds = make(HCV, { regions: ["eu-west-1", "us-east-1"] });
    expect(await creds.refusal()).toBe(IAC_RUNNER_REFUSALS.hcvNoRegion);
    expect(await failure(creds.forRun(CALL))).toBe(IAC_RUNNER_REFUSALS.hcvNoRegion);
    askedNobody();
  });
});
