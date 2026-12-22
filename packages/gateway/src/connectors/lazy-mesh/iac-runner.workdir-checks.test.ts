import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSandboxPolicy, SANDBOX_POLICY_ENV } from "../../platform/sandbox/sandbox-policy.ts";
import { scanForGitEntry } from "../connector-writes/iac-git-scan.ts";
import { IAC_PREFLIGHT_REFUSALS } from "../connector-writes/iac-limits.ts";
import { buildBoundWriteCapabilities } from "../registry.ts";
import { iacProtectedRootsFor, iacRootFor } from "./iac-runner.ts";
import { setupIacRunnerTests } from "./testing/iac-runner.test-helpers.ts";

const { root, work, paths, pathDeps, runner, openRun, PLAN_INPUT } = setupIacRunnerTests();

// ---------------------------------------------------------------------------------------------
// Adversarial-review fixes (items 4, 5, 6): the approved root, the nested-workdir lock, the
// live count taken before the first await.

describe("a symlinked or junctioned cache root (review item 4)", () => {
  test("show and apply accept a plan under an approved root reached through a link", async () => {
    const realCache = join(root, "real-cache");
    mkdirSync(join(realCache, "sandbox"), { recursive: true });
    const linkCache = join(root, "link-cache");
    symlinkSync(realCache, linkCache, "junction");
    const linkedPaths = { ...paths, sandboxDir: join(linkCache, "sandbox") };
    const { r, children } = runner("answer", { paths: linkedPaths });
    const run = await openRun(r); // the first preflight sweeps the iac root
    const approved = join(linkCache, "iac-runs", "approved", "a".repeat(32), "b".repeat(32));
    mkdirSync(approved, { recursive: true });
    const planFile = join(approved, "plan.tfplan");
    writeFileSync(planFile, "x");
    await r.execute("iac_terraform_show_json", { workingDirectory: work, planFile });
    await r.execute("iac_terraform_apply", {
      workingDirectory: work,
      planFile,
      planSha256: "0".repeat(64),
    });
    expect(children).toHaveLength(2);
    // The grant is on the REAL directory, the one the kernel resolves.
    const show = parseSandboxPolicy(children[0]?.spec.env[SANDBOX_POLICY_ENV] ?? "");
    expect(show.permissions.filesystem.read).toContain(
      join(realpathSync.native(realCache), "iac-runs", "approved", "a".repeat(32)),
    );
    run.release();
  });
});

describe("the folders an approved Terraform directory may not overlap (review item 10)", () => {
  const p = {
    dataDir: "/d/data",
    configDir: "/d/config",
    sandboxDir: "/d/cache/nimbus/sandbox",
    extensionsDir: "/d/ext",
    tempDir: "/tmp/nimbus",
  };

  test("data, config, extensions, the temp folder, the whole cache root and the iac root", () => {
    const roots = iacProtectedRootsFor(p, "darwin", "/run/user/1");
    for (const r of [
      "/d/data",
      "/d/config",
      "/d/cache/nimbus/sandbox",
      "/d/ext",
      "/tmp/nimbus",
      "/d/cache/nimbus",
      iacRootFor(p),
    ]) {
      expect(roots).toContain(r);
    }
    expect(roots).not.toContain("/run/user/1"); // the runtime directory is a Linux fact
  });

  test("on Linux the runtime directory (the gateway's socket) is protected when it is set", () => {
    expect(iacProtectedRootsFor(p, "linux", "/run/user/1")).toContain("/run/user/1");
    expect(iacProtectedRootsFor(p, "linux", undefined)).not.toContain("/run/user/1");
    expect(iacProtectedRootsFor(p, "linux", "")).not.toContain("");
  });
});

describe("a Git repository beneath the working directory (owner ruling OR-D2-8)", () => {
  const GIT_REASON = IAC_PREFLIGHT_REFUSALS.gitRepository;

  test("the preflight refuses it with the fixed reason that names a subdirectory", async () => {
    const { r } = runner("answer", { pathDeps: { ...pathDeps, gitScan: () => "found" } });
    const out = await r.preflight("iac_terraform_apply", { workingDirectory: work });
    expect(out).toEqual({ ok: false, reason: GIT_REASON });
    expect(GIT_REASON).toContain("subdirectory without a repository");
  });

  test("a walk over its caps or unreadable is refused too (fail closed)", async () => {
    for (const scan of ["over-cap", "unreadable"] as const) {
      const { r } = runner("answer", { pathDeps: { ...pathDeps, gitScan: () => scan } });
      expect(await r.preflight("iac_terraform_apply", { workingDirectory: work })).toEqual({
        ok: false,
        reason: GIT_REASON,
      });
    }
  });

  test("a repository that appears after the preflight stops the next child", async () => {
    let scan: "clean" | "found" = "clean";
    const { r, children } = runner("answer", {
      pathDeps: { ...pathDeps, gitScan: () => scan },
    });
    const run = await openRun(r);
    scan = "found";
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow(
      "Git repository in it or beneath it",
    );
    expect(children).toEqual([]);
    run.release();
  });
});

describe("recheckGit: the bounded scan after the plan child has exited (D2 whole-branch review 5)", () => {
  test("a directory that gained a .git since the preflight is refused with the fixed reason; a clean one is not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-iac-recheck-"));
    try {
      const { r } = runner("answer", {
        pathDeps: { ...pathDeps, gitScan: (d: string) => scanForGitEntry(d) },
      });
      expect(r.recheckGit(dir)).toBeUndefined();
      mkdirSync(join(dir, "sub", ".git"), { recursive: true });
      expect(r.recheckGit(dir)).toBe(IAC_PREFLIGHT_REFUSALS.gitRepository);
      // Nothing is deleted: the owner's directory is left as the child left it.
      expect(existsSync(join(dir, "sub", ".git"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("through the production capabilities over the real runner: a .git planted after the preflight stops the settle", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-iac-recheck2-")));
    try {
      const { r } = runner("answer", {
        grants: () => ({ workdirs: [dir], clouds: [], regions: [], net: [] }),
        pathDeps: { ...pathDeps, gitScan: (d: string) => scanForGitEntry(d) },
      });
      const run = await r.preflight("iac_terraform_apply", { workingDirectory: dir });
      expect(run.ok).toBe(true);
      const caps = buildBoundWriteCapabilities(r);
      const ctx = {
        settle: "iac-terraform" as const,
        input: {},
        reply: {},
        workingDirectory: dir,
        showPlan: async () => ({}),
      };
      // Clean: the settle goes on (and fails later, on the reply it was not given).
      await expect(caps.settle("iac_terraform_apply", ctx)).rejects.not.toThrow(
        IAC_PREFLIGHT_REFUSALS.gitRepository,
      );
      mkdirSync(join(dir, ".git"));
      await expect(caps.settle("iac_terraform_apply", ctx)).rejects.toThrow(
        IAC_PREFLIGHT_REFUSALS.gitRepository,
      );
      expect(existsSync(join(dir, ".git"))).toBe(true);
      if (run.ok) run.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unreadable or over-cap tree is not clean (fail closed)", () => {
    for (const answer of ["unreadable", "over-cap"] as const) {
      const { r } = runner("answer", { pathDeps: { ...pathDeps, gitScan: () => answer } });
      expect(r.recheckGit(work)).toBe(IAC_PREFLIGHT_REFUSALS.gitRepository);
    }
  });
});
