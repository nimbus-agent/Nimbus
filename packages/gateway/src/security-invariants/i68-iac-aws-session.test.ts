import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import type { IacAwsSource } from "../config/iac-aws-source.ts";
import { writeConnectorSecret } from "../connectors/connector-vault.ts";
import { IAC_TOOL_TIMEOUTS_MS } from "../connectors/connector-writes/iac-limits.ts";
import type { IacAwsJit } from "../connectors/lazy-mesh/iac-runner/iac-aws-credentials.ts";
import { stsHostFor } from "../connectors/lazy-mesh/iac-runner/iac-jit-aws.ts";
import { sessionSecondsFor } from "../connectors/lazy-mesh/iac-runner/iac-jit-session.ts";
import {
  IAC_RUNNER_REFUSALS,
  IAC_TOOL_PROFILE,
  type IacRunnerDeps,
} from "../connectors/lazy-mesh/iac-runner.ts";
import { setupIacRunnerTests } from "../connectors/lazy-mesh/testing/iac-runner.test-helpers.ts";
import { dbExec } from "../db/write.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { SpawnCaptureOptions, SpawnCaptureResult } from "../platform/spawn-capture.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";

// I68 (Phase 12 Wave 5): with `[iac] aws_role_arn` set, no infrastructure child's environment carries the stored AWS
// credential. Each child gets its own short session, and a role that is not usable, a request that cannot be ledgered
// or an answer that cannot be used refuses the call: nothing falls back to the stored key. The static half is D54.

const ROLE = "arn:aws:iam::123456789012:role/NimbusDeploy";
const STORED = ["AKIASTOREDSENTINEL", "stored-secret-sentinel", "stored-profile-sentinel"] as const;
const NOW = Date.parse("2026-12-22T12:00:00Z");
const T = setupIacRunnerTests();
const GRANTED = {
  workdirs: [T.work],
  clouds: ["aws" as const],
  regions: ["eu-west-1"],
  net: [],
};

let db: Database;
let vault: NimbusVault;
interface Asked {
  readonly argv: readonly string[];
  readonly env: Record<string, string>;
  /** The `credential` rows in the ledger when the command started. */
  readonly rows: number;
}
let asked: Asked[];

beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  asked = [];
  vault = createMockVault();
  await writeConnectorSecret(vault, "aws", "access_key_id", STORED[0]);
  await writeConnectorSecret(vault, "aws", "secret_access_key", STORED[1]);
  await writeConnectorSecret(vault, "aws", "profile", STORED[2]);
  await writeConnectorSecret(vault, "aws", "default_region", "eu-west-1");
});
afterEach(() => db.close());

const ledger = () =>
  db
    .query(
      "SELECT source_id, destination, method FROM egress_ledger WHERE source_type = 'credential'",
    )
    .all() as Array<{ source_id: string; destination: string; method: string }>;
const audits = () =>
  (
    db
      .query("SELECT action_json FROM audit_log WHERE action_type = 'credential.jit.mint'")
      .all() as Array<{ action_json: string }>
  ).map((r) => r.action_json);

function answer(n: number, over: Record<string, unknown> = {}): SpawnCaptureResult {
  const Credentials = {
    AccessKeyId: `ASIASESSION${String(n)}`,
    SecretAccessKey: `session-secret-${String(n)}`,
    SessionToken: `session-token-${String(n)}`,
    Expiration: "2026-12-22T13:00:00+00:00",
    ...over,
  };
  return { ok: true, stdout: JSON.stringify({ Credentials }), stderr: "", code: 0 };
}

function make(
  opts: {
    source?: IacAwsSource;
    reply?: (n: number) => SpawnCaptureResult;
    over?: Partial<IacRunnerDeps>;
  } = {},
) {
  const awsJit: IacAwsJit = {
    source: opts.source ?? { kind: "role", arn: ROLE },
    db,
    now: () => NOW,
    run: async (argv: readonly string[], o: SpawnCaptureOptions = {}) => {
      asked.push({ argv, env: o.env ?? {}, rows: ledger().length });
      return (opts.reply ?? answer)(asked.length);
    },
  };
  return T.runner("answer", {
    grants: () => GRANTED,
    vault,
    awsJit,
    resolveBinary: (name) => `/opt/bin/${name}`,
    ...opts.over,
  });
}
const cfnRead = { stackName: "web" };
const flat = (env: Record<string, string>): string => JSON.stringify(env);

describe("I68 - an infrastructure child gets a temporary AWS credential, never the stored one", () => {
  test("a plan and each CloudFormation read get their own session and nothing stored", async () => {
    const { r, children } = make();
    const run = await T.openRun(r);
    await r.execute("iac_terraform_plan", T.PLAN_INPUT);
    run.release();
    await r.execute("iac_cloudformation_stack_get", cfnRead);
    await r.execute("iac_terraform_init", T.PLAN_INPUT);
    expect(children).toHaveLength(3);
    children.forEach((c, i) => {
      const env = c.spec.env;
      for (const secret of STORED) expect(flat(env)).not.toContain(secret);
      expect(env["AWS_PROFILE"]).toBeUndefined();
      expect(env["AWS_ACCESS_KEY_ID"]).toBe(`ASIASESSION${String(i + 1)}`);
      expect(env["AWS_SESSION_TOKEN"]).toBe(`session-token-${String(i + 1)}`);
      expect(env["AWS_REGION"]).toBe("eu-west-1");
      expect(env["AWS_EC2_METADATA_DISABLED"]).toBe("true");
      expect(env["AWS_SHARED_CREDENTIALS_FILE"]).toBe("/dev/null");
    });
  });

  test("the request: ledgered first, to the named host, no secret in its arguments, reads narrowed", async () => {
    const { r } = make();
    await r.execute("iac_cloudformation_stack_get", cfnRead);
    const { argv, env, rows } = asked[0] as Asked;
    expect(rows).toBe(1);
    const session = argv[argv.indexOf("--role-session-name") + 1] ?? "";
    expect(session).toMatch(/^nimbus-[0-9a-f]{8}$/);
    expect(argv.slice(0, 5)).toEqual(["/opt/bin/aws", "sts", "assume-role", "--role-arn", ROLE]);
    expect(argv[argv.indexOf("--endpoint-url") + 1]).toBe("https://sts.eu-west-1.amazonaws.com");
    expect(argv[argv.indexOf("--duration-seconds") + 1]).toBe("900");
    expect(argv[argv.indexOf("--policy") + 1]).toContain('"cloudformation:Describe*"');
    for (const secret of STORED) expect(argv.join(" ")).not.toContain(secret);
    expect(env["AWS_SECRET_ACCESS_KEY"]).toBe(STORED[1]);
    expect(ledger()).toEqual([
      { source_id: session, destination: "sts.eu-west-1.amazonaws.com", method: "sts.assume_role" },
    ]);
    const [row] = audits();
    expect(JSON.parse(row ?? "{}")).toMatchObject({
      outcome: "minted",
      role: ROLE,
      sessionName: session,
    });
    expect(row).not.toContain("session-secret");
    expect(row).not.toContain("session-token");
  });

  test("a Terraform run is not narrowed", async () => {
    const { r } = make();
    await r.execute("iac_terraform_init", T.PLAN_INPUT);
    expect(asked[0]?.argv).not.toContain("--policy");
  });

  test("every failure refuses, starts no child, and gives the directory back", async () => {
    const failed = (code: number | null): SpawnCaptureResult => ({
      ok: false,
      stdout: "",
      stderr: "AccessDenied: arn:aws:iam::999:user/secret-name",
      code,
    });
    const cases: ReadonlyArray<readonly [string, () => SpawnCaptureResult, string]> = [
      ["refused", () => failed(254), IAC_RUNNER_REFUSALS.jitRefused],
      ["no answer", () => failed(null), IAC_RUNNER_REFUSALS.jitNoAnswer],
      ["not JSON", () => ({ ...answer(1), stdout: "{" }), IAC_RUNNER_REFUSALS.jitUnusable],
      ["no token", () => answer(1, { SessionToken: "" }), IAC_RUNNER_REFUSALS.jitUnusable],
      [
        "a line break in the key",
        () => answer(1, { AccessKeyId: "A\nB" }),
        IAC_RUNNER_REFUSALS.jitUnusable,
      ],
      [
        "a loose date",
        () => answer(1, { Expiration: "tomorrow" }),
        IAC_RUNNER_REFUSALS.jitUnusable,
      ],
      [
        "expires before the run could end",
        () => answer(1, { Expiration: "2026-12-22T12:05:00Z" }),
        IAC_RUNNER_REFUSALS.jitUnusable,
      ],
    ];
    for (const [name, reply, text] of cases) {
      const { r, children } = make({ reply });
      const run = await T.openRun(r);
      const err = await r.execute("iac_terraform_plan", T.PLAN_INPUT).catch((e: unknown) => e);
      expect({ name, text: (err as Error).message }).toEqual({ name, text });
      run.release();
      expect(children).toEqual([]);
      (await T.openRun(r)).release();
    }
    expect(audits().join("\n")).not.toContain("secret-name");
  });

  test("an invalid role refuses before the owner is asked, and in the call itself", async () => {
    const { r, children } = make({ source: { kind: "invalid" } });
    const reason: string = IAC_RUNNER_REFUSALS.jitInvalidSource;
    const refused = { ok: false as const, reason };
    expect(await r.preflight("iac_terraform_apply", T.PLAN_INPUT)).toEqual(refused);
    expect(await r.preflight("iac_cloudformation_deploy", {})).toEqual(refused);
    await expect(r.execute("iac_cloudformation_stack_get", cfnRead)).rejects.toThrow(
      refused.reason,
    );
    expect(children).toEqual([]);
    expect(asked).toEqual([]);
  });

  test("no region, a region of another partition, or no aws command refuses in the preflight", async () => {
    const reason = async (over: Partial<IacRunnerDeps> = {}, arn = ROLE) => {
      const out = await make({ source: { kind: "role", arn }, over }).r.preflight(
        "iac_terraform_apply",
        T.PLAN_INPUT,
      );
      return out.ok ? undefined : out.reason;
    };
    expect(await reason({}, ROLE.replace("arn:aws:", "arn:aws-cn:"))).toBe(
      IAC_RUNNER_REFUSALS.jitNoRegion,
    );
    expect(
      await reason({ resolveBinary: (n) => (n === "aws" ? undefined : `/opt/bin/${n}`) }),
    ).toBe(IAC_RUNNER_REFUSALS.jitNoCli);
    await vault.delete("aws.default_region");
    expect(await reason()).toBe(IAC_RUNNER_REFUSALS.jitNoRegion);
    // A run that carries no AWS credential is not concerned.
    expect(await reason({ grants: () => ({ ...GRANTED, clouds: [] }) })).toBeUndefined();
    expect(asked).toEqual([]);
  });

  test("a request that cannot be ledgered is not made", async () => {
    const { r, children } = make();
    dbExec(db, "DROP TABLE egress_ledger");
    asked = [];
    await expect(r.execute("iac_cloudformation_stack_get", cfnRead)).rejects.toThrow();
    expect(asked).toEqual([]);
    expect(children).toEqual([]);
  });

  test("a gateway that stops while AWS answers starts no child", async () => {
    let stop = async (): Promise<void> => undefined;
    const { r, children } = make({
      reply: (n) => {
        void stop();
        return answer(n);
      },
    });
    stop = () => r.stop();
    await expect(r.execute("iac_cloudformation_stack_get", cfnRead)).rejects.toThrow(
      IAC_RUNNER_REFUSALS.stopping,
    );
    expect(children).toEqual([]);
  });

  test("a CloudFormation profile that cannot be built leaves no scratch folder and no child", async () => {
    const unreadable: string[] = [];
    unreadable[Symbol.iterator] = () => {
      throw new Error("no profile");
    };
    const removed: string[] = [];
    const { r, children } = make({
      over: { extraReadPaths: unreadable, removeTree: (p) => void removed.push(p) },
    });
    const call = r.execute("iac_cloudformation_changeset_create", {
      stackName: "web",
      templateBody: "{}",
    });
    await expect(call).rejects.toThrow("no profile");
    expect(children).toEqual([]);
    expect(removed.some((p) => p.includes("scratch"))).toBe(true);
  });

  test("a grant release that throws still gives the directory back", async () => {
    let calls = 0;
    const { r } = make({
      over: {
        revokerFor: () => {
          calls += 1;
          if (calls === 2) throw new Error("no helper");
          return { active: false, revoke: async () => undefined };
        },
      },
    });
    const run = await T.openRun(r);
    await r.execute("iac_terraform_plan", T.PLAN_INPUT).catch(() => undefined);
    run.release();
    expect(calls).toBeGreaterThanOrEqual(2);
    (await T.openRun(r)).release();
  });

  test("two runs of one directory still cannot both open while the role is checked", async () => {
    const { r } = make();
    const both = await Promise.all([
      r.preflight("iac_terraform_apply", T.PLAN_INPUT),
      r.preflight("iac_terraform_apply", T.PLAN_INPUT),
    ]);
    expect(both.filter((o) => o.ok)).toHaveLength(1);
  });

  test("without a role the stored credential is used and AWS is asked nothing", async () => {
    const { r, children } = make({ source: { kind: "off" } });
    await r.execute("iac_cloudformation_stack_get", cfnRead);
    expect(children[0]?.spec.env["AWS_ACCESS_KEY_ID"]).toBe(STORED[0]);
    expect(asked).toEqual([]);
    expect(r.awsCredentialNote()).toBeUndefined();
    expect(make().r.awsCredentialNote()).toBe(`temporary, from role ${ROLE}`);
  });

  test("the approval describes the credential the plan was given, though the grant is gone by then", async () => {
    let grants = GRANTED;
    const { r } = make({ over: { grants: () => grants } });
    const run = await T.openRun(r);
    const { workingDirectory } = T.PLAN_INPUT;
    expect(r.awsCredentialNote(workingDirectory)).toBeUndefined();
    await r.execute("iac_terraform_plan", T.PLAN_INPUT).catch(() => undefined);
    grants = { ...GRANTED, clouds: [] };
    expect(r.awsCredentialNote(workingDirectory)).toBe(`temporary, from role ${ROLE}`);
    run.release();
  });

  test("a plan that was given no AWS credential claims none", async () => {
    const { r } = make({ over: { grants: () => ({ ...GRANTED, clouds: [] }) } });
    const run = await T.openRun(r);
    await r.execute("iac_terraform_plan", T.PLAN_INPUT).catch(() => undefined);
    expect(r.awsCredentialNote(T.PLAN_INPUT.workingDirectory)).toBeUndefined();
    run.release();
  });

  test("every AWS tool's session outlives its run and fits AWS's one-hour limit", () => {
    for (const [tool, kind] of Object.entries(IAC_TOOL_PROFILE)) {
      if (kind === "show") continue;
      const budget = IAC_TOOL_TIMEOUTS_MS[tool] ?? 0;
      const seconds = sessionSecondsFor({ toolId: tool, budgetMs: budget });
      expect(seconds * 1000).toBeGreaterThan(budget + 60_000);
      expect(seconds).toBeLessThanOrEqual(3600);
    }
  });

  test("the STS host is the region's own, in the role's partition only", () => {
    const cn = ROLE.replace("arn:aws:", "arn:aws-cn:");
    const gov = ROLE.replace("arn:aws:", "arn:aws-us-gov:");
    expect(stsHostFor(cn, "cn-north-1")).toBe("sts.cn-north-1.amazonaws.com.cn");
    expect(stsHostFor(gov, "us-gov-west-1")).toBe("sts.us-gov-west-1.amazonaws.com");
    expect(stsHostFor(ROLE, "us-gov-west-1")).toBeUndefined();
    expect(stsHostFor(ROLE, "evil.example.com#")).toBeUndefined();
  });

  test("the gateway gives its mesh the setting it read at boot", async () => {
    const src = stripComments(
      await read("packages/gateway/src/platform/assemble/scheduler-mesh.ts"),
    );
    expect(src).toContain("...iacAwsJitOptions(db, paths),");
  });
});
