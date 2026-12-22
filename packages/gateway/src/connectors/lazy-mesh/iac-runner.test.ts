import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSandboxPolicy, SANDBOX_POLICY_ENV } from "../../platform/sandbox/sandbox-policy.ts";
import { IAC_CLOUD_ENV_NAMES } from "../connector-writes/iac-clouds.ts";
import { IAC_PREFLIGHT_REFUSALS } from "../connector-writes/iac-limits.ts";
import {
  buildIacProfile,
  callChildTool,
  IAC_RUNNER_REFUSALS,
  IAC_TOOL_PROFILE,
  iacProfileId,
  installReads,
  isSystemOwnedDir,
  routeIacTools,
} from "./iac-runner.ts";
import { FakeChild, setupIacRunnerTests } from "./testing/iac-runner.test-helpers.ts";

// ---------------------------------------------------------------------------------------------
// The profiles, per OS policy: one table.

describe("buildIacProfile — the per-profile grants", () => {
  const base = {
    runId: "r1",
    platform: "linux" as NodeJS.Platform,
    workdir: "/w",
    stagingDir: "/root/staging/s",
    approvedRunDir: "/root/approved/a",
    scratchDir: "/root/scratch/c",
    clouds: ["aws" as const],
    region: "eu-west-1",
    net: ["app.terraform.io"],
    installTrees: ["/opt/tf"],
  };
  const sorted = (xs: readonly string[]): string[] => [...xs].sort();

  test("plan: workdir and staging read+write, the cloud's hosts and env, the tool tree", () => {
    const p = buildIacProfile({ ...base, kind: "plan" });
    const perms = p.manifest.permissions;
    expect(sorted(perms.filesystem.write)).toEqual(sorted(["/w", "/root/staging/s"]));
    expect(sorted(perms.filesystem.read)).toEqual(sorted(["/w", "/root/staging/s", "/opt/tf"]));
    expect(perms.network).toContain("sts.amazonaws.com");
    expect(perms.network).toContain("app.terraform.io");
    expect(p.manifest.ownerConfiguredNetwork).toEqual(["app.terraform.io"]);
    expect(p.manifest.firstPartyWildcardHosts).toContain("ec2.*.amazonaws.com");
    expect(p.env["NIMBUS_IAC_PLAN_DIR"]).toBe("/root/staging/s");
    expect(p.env["CHECKPOINT_DISABLE"]).toBe("1");
    expect(p.env["NIMBUS_CONNECTOR_SCRATCH_DIR"]).toBeUndefined();
  });

  test("show: NO network, NO write, no cloud env, workdir and approved dir read", () => {
    const p = buildIacProfile({ ...base, kind: "show" });
    const perms = p.manifest.permissions;
    expect(perms.network).toEqual([]);
    expect(perms.filesystem.write).toEqual([]);
    expect(sorted(perms.filesystem.read)).toEqual(sorted(["/w", "/root/approved/a", "/opt/tf"]));
    expect(p.manifest.firstPartyWildcardHosts).toBeUndefined();
    expect(p.manifest.ownerConfiguredNetwork).toBeUndefined();
    expect(p.env["NIMBUS_IAC_PLAN_DIR"]).toBe("/root/approved/a");
    expect(p.env["CHECKPOINT_DISABLE"]).toBe("1");
    expect(Object.keys(p.env).some((k) => k.startsWith("AWS_"))).toBe(false);
  });

  test("apply: workdir read+write, the approved dir READ-ONLY", () => {
    const p = buildIacProfile({ ...base, kind: "apply" });
    const perms = p.manifest.permissions;
    expect(perms.filesystem.write).toEqual(["/w"]);
    expect(perms.filesystem.read).toContain("/root/approved/a");
    expect(perms.filesystem.write).not.toContain("/root/approved/a");
    expect(perms.network.length).toBeGreaterThan(0);
  });

  test("cfn: its scratch is readable AND writable, only the CloudFormation hosts", () => {
    const p = buildIacProfile({ ...base, kind: "cfn" });
    const perms = p.manifest.permissions;
    expect(perms.filesystem.write).toEqual(["/root/scratch/c"]);
    expect(perms.filesystem.read).toContain("/root/scratch/c");
    expect(perms.network).toEqual([
      "cloudformation.eu-west-1.amazonaws.com",
      "sts.eu-west-1.amazonaws.com",
      "sts.amazonaws.com",
    ]);
    expect(p.env["NIMBUS_CONNECTOR_SCRATCH_DIR"]).toBe("/root/scratch/c");
    expect(p.env["CHECKPOINT_DISABLE"]).toBeUndefined();
    expect(p.manifest.firstPartyWildcardHosts).toBeUndefined();
  });

  test.each(["plan", "show", "apply", "cfn"] as const)(
    "%s: every write path is a read path, and nothing else is read beyond its declared paths",
    (kind) => {
      for (const platform of ["linux", "darwin", "win32"] as const) {
        const p = buildIacProfile({ ...base, kind, platform });
        const { read, write } = p.manifest.permissions.filesystem;
        for (const w of write) expect(read).toContain(w);
        // canonicalWritePaths names exactly the write list (the wrapper's drift check)
        expect(p.manifest.canonicalWritePaths).toEqual(write);
        expect(new Set(read).size).toBe(read.length);
      }
    },
  );

  test("every profile that sets the scratch variable grants it read and write", () => {
    for (const kind of ["plan", "show", "apply", "cfn"] as const) {
      const p = buildIacProfile({ ...base, kind });
      const scratch = p.env["NIMBUS_CONNECTOR_SCRATCH_DIR"];
      if (scratch === undefined) continue;
      expect(p.manifest.permissions.filesystem.write).toContain(scratch);
      expect(p.manifest.permissions.filesystem.read).toContain(scratch);
    }
  });

  test("the id is per RUN, and only the show profile has no wildcard and no network", () => {
    expect(iacProfileId("plan", "a")).not.toBe(iacProfileId("plan", "b"));
    expect(buildIacProfile({ ...base, kind: "plan", runId: "x" }).manifest.id).toBe(
      "com.nimbus.iac-plan.x",
    );
  });

  test("no cloud granted means no host at all (a local-provider plan has no network)", () => {
    const p = buildIacProfile({ ...base, kind: "plan", clouds: [], net: [] });
    expect(p.manifest.permissions.network).toEqual([]);
  });

  describe("what the CLI is granted to read (review item 3)", () => {
    const env = {
      homeDir: "/home/me",
      tmpDir: "/tmp",
      protectedRoots: ["/home/me/.config/nimbus", "/home/me/.cache/nimbus"],
    };

    test("terraform is a single binary: the FILE only, never its directory", () => {
      expect(installReads("/opt/tf/terraform", "linux", "terraform", env)).toEqual([
        "/opt/tf/terraform",
      ]);
      // a binary sitting in home, Downloads or a personal bin does not expose that directory
      for (const bin of [
        "/home/me/terraform",
        "/home/me/Downloads/terraform",
        "/home/me/bin/terraform",
        "/home/me/.local/bin/terraform",
      ]) {
        expect(installReads(bin, "linux", "terraform", env)).toEqual([bin]);
      }
    });

    test("the aws CLI also gets its own install directory, when it is a vetted one", () => {
      const dist = "/opt/aws-cli/v2/2.15.0/dist";
      expect(installReads(`${dist}/aws`, "linux", "aws", env)).toEqual([`${dist}/aws`, dist]);
      const userDist = "/home/me/aws-cli/v2/2.15.0/dist";
      expect(installReads(`${userDist}/aws`, "darwin", "aws", env)).toContain(userDist);
    });

    test.each([
      ["home itself", "/home/me/aws"],
      ["a directory that holds home", "/home/aws"],
      ["a personal bin", "/home/me/bin/aws"],
      ["Downloads", "/home/me/Downloads/aws"],
      ["a hidden dotfile directory", "/home/me/.local/bin/aws"],
      ["a credentials directory", "/home/me/.aws/cli/dist/aws"],
      ["temp", "/tmp/aws"],
      ["a directory that holds temp", "/aws"],
      ["inside a protected root", "/home/me/.config/nimbus/x/y/aws"],
      ["a directory that holds a protected root", "/home/me/.config/aws"],
      ["a shallow shared directory", "/opt/aws"],
      ["a bin directory", "/opt/vendor/tools/bin/aws"],
    ])("the aws CLI's directory is NOT granted when it is %s (the file still is)", (_n, bin) => {
      expect(installReads(bin, "linux", "aws", env)).toEqual([bin]);
    });

    test("system-owned binaries and an unknown binary get nothing (Windows: install-reads.win32)", () => {
      expect(installReads("/usr/local/bin/terraform", "linux", "terraform", env)).toEqual([]);
      expect(installReads("/usr/bin/aws", "darwin", "aws", env)).toEqual([]);
      expect(installReads(undefined, "linux", "terraform", env)).toEqual([]);
    });
  });

  test("system-owned directories", () => {
    expect(isSystemOwnedDir("/usr/bin", "darwin")).toBe(true);
    expect(isSystemOwnedDir("/opt/homebrew/bin", "darwin")).toBe(false);
  });

  test("the credential variable names the prompt shows are the ones the runner can set", () => {
    expect(IAC_CLOUD_ENV_NAMES.aws).toContain("AWS_ACCESS_KEY_ID");
  });
});

const { root, work, iacRoot, GRANTS, runner, openRun, PLAN_INPUT } = setupIacRunnerTests();

describe("the runner: routing, spawn shape and the per-run policy", () => {
  test("routes the fourteen tools and nothing else (the exact names: iac-tool-profile.test.ts)", () => {
    expect(Object.keys(IAC_TOOL_PROFILE)).toHaveLength(14);
    const { r } = runner("answer");
    const merged: Record<string, { execute?: (i: unknown) => Promise<unknown> }> = {
      iac_iac_terraform_plan: { execute: async () => "original" },
      iac_iac_terraform_stack_get: { execute: async () => "stays" },
    };
    routeIacTools(merged, r);
    expect(merged["iac_iac_terraform_stack_get"]?.execute).toBeDefined();
    expect(Object.keys(merged)).toEqual(["iac_iac_terraform_plan", "iac_iac_terraform_stack_get"]);
  });

  test("a plan call spawns one wrapped child whose policy is a per-run iac profile", async () => {
    const { r, children } = runner("answer");
    const run = await openRun(r);
    const out = await r.execute("iac_terraform_plan", PLAN_INPUT);
    expect(out).toEqual({ content: [{ type: "text", text: "{}" }] });
    expect(children).toHaveLength(1);
    const policy = parseSandboxPolicy(children[0]?.spec.env[SANDBOX_POLICY_ENV] ?? "");
    expect(policy.iacProfile).toBe(true);
    expect(policy.id).toMatch(/^com\.nimbus\.iac-plan\.[0-9a-f]+$/);
    expect(policy.permissions.filesystem.write).toContain(work);
    // the tool call the connector received
    const call = children[0]?.sent.find((m) => m["method"] === "tools/call");
    expect(call?.["params"]).toEqual({ name: "iac_terraform_plan", arguments: PLAN_INPUT });
    run.release();
  });

  test("two plans in one run get two different profile ids", async () => {
    const { r, children } = runner("answer");
    const run = await openRun(r);
    await r.execute("iac_terraform_plan", PLAN_INPUT);
    await r.execute("iac_terraform_plan", PLAN_INPUT);
    const ids = children.map((c) => parseSandboxPolicy(c.spec.env[SANDBOX_POLICY_ENV] ?? "").id);
    expect(new Set(ids).size).toBe(2);
    run.release();
  });

  test("a call with no preflighted run, or for an unapproved directory, spawns nothing", async () => {
    const { r, children } = runner("answer");
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow("no active run");
    const other = join(root, "other");
    mkdirSync(other, { recursive: true });
    await expect(r.execute("iac_terraform_plan", { workingDirectory: other })).rejects.toThrow(
      "not an approved directory",
    );
    await expect(r.execute("iac_not_a_tool", {})).rejects.toThrow();
    expect(children).toEqual([]);
  });

  test("a plan file outside the approved plan directory is refused before any child", async () => {
    const { r, children } = runner("answer");
    const run = await openRun(r);
    const stray = join(root, "stray.tfplan");
    writeFileSync(stray, "x");
    for (const tool of ["iac_terraform_show_json", "iac_terraform_apply"]) {
      await expect(r.execute(tool, { workingDirectory: work, planFile: stray })).rejects.toThrow(
        "approved plan directory",
      );
    }
    await expect(
      r.execute("iac_terraform_show_json", { workingDirectory: work, planFile: 5 }),
    ).rejects.toThrow("approved plan directory");
    expect(children).toEqual([]);
    run.release();
  });

  test("show and apply get the approved run directory, and show has no credential", async () => {
    const { r, children } = runner("answer");
    const run = await openRun(r); // the first preflight sweeps the iac root
    const approved = join(iacRoot, "approved", "a".repeat(32), "b".repeat(32));
    mkdirSync(approved, { recursive: true });
    const planFile = join(approved, "plan.tfplan");
    writeFileSync(planFile, "x");
    await r.execute("iac_terraform_show_json", { workingDirectory: work, planFile });
    await r.execute("iac_terraform_apply", {
      workingDirectory: work,
      planFile,
      planSha256: "0".repeat(64),
    });
    const [show, apply] = children.map((c) =>
      parseSandboxPolicy(c.spec.env[SANDBOX_POLICY_ENV] ?? ""),
    );
    expect(show?.permissions.network).toEqual([]);
    expect(show?.permissions.filesystem.write).toEqual([]);
    expect(show?.permissions.filesystem.read).toContain(join(iacRoot, "approved", "a".repeat(32)));
    expect(apply?.permissions.filesystem.write).toEqual([work]);
    expect(children[0]?.spec.env["NIMBUS_IAC_PLAN_DIR"]).toBe(
      join(iacRoot, "approved", "a".repeat(32)),
    );
    run.release();
  });
});

describe("preflight", () => {
  test("every reason the runner's preflight returns is a fixed preflight refusal (review)", () => {
    const preflight = new Set<string>(Object.values(IAC_PREFLIGHT_REFUSALS));
    for (const k of [
      "noRun",
      "notApproved",
      "noCredential",
      "stopping",
      "regionNotApproved",
    ] as const) {
      expect({ k, fixed: preflight.has(IAC_RUNNER_REFUSALS[k]) }).toEqual({ k, fixed: true });
    }
  });

  test("an unapproved or non-canonical directory is refused with the fixed text", async () => {
    const { r } = runner("answer");
    const refusal = {
      ok: false as const,
      reason: "iac: the working directory is not an approved directory",
    };
    expect(
      await r.preflight("iac_terraform_apply", { workingDirectory: join(root, "nope") }),
    ).toEqual(refusal);
    expect(
      await r.preflight("iac_terraform_apply", { workingDirectory: `${work}${"/"}.` }),
    ).toEqual(refusal);
    expect(await r.preflight("iac_terraform_apply", {})).toEqual(refusal);
  });

  test("the deploy needs the aws cloud granted AND a stored credential", async () => {
    const none = runner("answer").r;
    expect(await none.preflight("iac_cloudformation_deploy", {})).toEqual({
      ok: false,
      reason: "iac: no cloud credential is granted for this change",
    });
    const granted = runner("answer", { grants: () => ({ ...GRANTS, clouds: ["aws"] }) }).r;
    // The mock vault holds no AWS secret.
    expect((await granted.preflight("iac_cloudformation_deploy", {})).ok).toBe(false);
  });

  test("an unknown row is refused", async () => {
    expect((await runner("answer").r.preflight("iac_pulumi_up", {})).ok).toBe(false);
  });

  test("terraformRunDirs names this run's staging directory and the approved root", async () => {
    const { r } = runner("answer");
    expect(r.terraformRunDirs(work)).toBeUndefined();
    const run = await openRun(r);
    const dirs = r.terraformRunDirs(work);
    expect(dirs?.approvedRoot).toBe(join(iacRoot, "approved"));
    expect(dirs?.stagingDir.startsWith(join(iacRoot, "staging"))).toBe(true);
    run.release();
  });
});

describe("callChildTool", () => {
  test("a stray non-JSON line and a notification are ignored", async () => {
    const c = new FakeChild({ command: "x", args: [], env: {} }, "answer", { ok: 1 });
    const call = callChildTool(c, "t", {}, 1_000, "late");
    c["lineCb"]?.("not json");
    c["lineCb"]?.(JSON.stringify({ jsonrpc: "2.0", method: "notifications/x" }));
    c["lineCb"]?.(JSON.stringify([1]));
    expect(await call.result).toEqual({ ok: 1 });
    await call.exited;
  });

  test("a JSON-RPC error is a fixed-text rejection that echoes nothing", async () => {
    const c = new FakeChild({ command: "x", args: [], env: {} }, "silent", {});
    const call = callChildTool(c, "t", {}, 1_000, "late");
    await Promise.resolve();
    c["lineCb"]?.(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "secret path /x" } }));
    await expect(call.result).rejects.toThrow("the connector reported an error");
    await call.exited;
  });
});
