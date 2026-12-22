import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSandboxPolicy, SANDBOX_POLICY_ENV } from "../../platform/sandbox/sandbox-policy.ts";
import type { AppContainerGrantRevoker } from "../../platform/sandbox/win32-grant-revoke.ts";
import { IAC_PREFLIGHT_REFUSALS } from "../connector-writes/iac-limits.ts";
import {
  IAC_RUNNER_REFUSALS,
  type IacGrantLedger,
  type IacLedgerEntry,
  iacRootFor,
} from "./iac-runner.ts";
import {
  CONFIG,
  type FakeKubeChild,
  PROD,
  setupIacRunnerKubeTests,
} from "./testing/iac-runner.kube.test-helpers.ts";

const { root, paths, makeRunner } = setupIacRunnerKubeTests();

const kubeRoot = join(iacRootFor(paths), "kube");
const policyOf = (c: FakeKubeChild) => parseSandboxPolicy(c.spec.env[SANDBOX_POLICY_ENV] ?? "");

describe("execute: one kube child per call", () => {
  test("a read names the pair, gets a per-run kube policy and a single-context kubeconfig", async () => {
    const { r, children } = makeRunner();
    await r.execute("k8s_pod_list", { context: "prod", namespace: "web" });
    expect(children).toHaveLength(1);
    const child = children[0] as FakeKubeChild;
    const policy = policyOf(child);
    expect(policy.iacProfile).toBe(true);
    expect(policy.id).toMatch(/^com\.nimbus\.iac-kube\.[0-9a-f]+$/);
    expect(policy.permissions.network).toEqual(["api.prod.example.com:6443"]);
    expect(policy.permissions.filesystem.write).toHaveLength(1);
    expect(policy.permissions.filesystem.write[0]).toContain(join(root, "cache", "iac-runs"));
    const call = child.sent.find((m) => m["method"] === "tools/call");
    expect(call?.["params"]).toEqual({
      name: "k8s_pod_list",
      arguments: { context: "prod", namespace: "web" },
    });
  });

  test("the child's kubeconfig holds exactly one context and no other credential, then is removed", async () => {
    const { r, children } = makeRunner();
    await r.execute("k8s_deployment_list", { context: "stage", namespace: "web" });
    const child = children[0] as FakeKubeChild;
    const file = child.spec.env["KUBECONFIG"] ?? "";
    expect(file.startsWith(kubeRoot)).toBe(true);
    expect(child.spec.env["KUBE_CONTEXT"]).toBe("stage");
    const parsed = JSON.parse(child.kubeconfigText ?? "{}") as {
      contexts: Array<{ name: string }>;
      clusters: unknown[];
      users: unknown[];
    };
    expect(parsed.contexts.map((c) => c.name)).toEqual(["stage"]);
    expect(parsed.clusters).toHaveLength(1);
    expect(parsed.users).toHaveLength(1);
    expect(child.kubeconfigText).toContain("STAGE-TOKEN");
    expect(child.kubeconfigText).not.toContain("PROD-TOKEN");
    expect(child.kubeconfigText).not.toContain("api.prod.example.com");
    // the per-run directory is gone once the child has exited
    await new Promise((res) => setTimeout(res, 20));
    expect(existsSync(file)).toBe(false);
  });

  test("an unapproved pair is refused before any child", async () => {
    const { r, children } = makeRunner();
    await expect(r.execute("k8s_pod_list", { context: "prod", namespace: "db" })).rejects.toThrow(
      IAC_RUNNER_REFUSALS.kubeNotApproved,
    );
    await expect(
      r.execute("k8s_rollout_restart", { context: "dev", namespace: "web", name: "a" }),
    ).rejects.toThrow(IAC_RUNNER_REFUSALS.kubeNotApproved);
    // a write tool never defaults its namespace
    await expect(
      r.execute("k8s_deployment_scale", { context: "prod", deploymentName: "a", replicas: 1 }),
    ).rejects.toThrow(IAC_RUNNER_REFUSALS.kubeNotApproved);
    expect(children).toEqual([]);
  });

  test("a read with no namespace means default, which must itself be approved", async () => {
    const { r, children } = makeRunner();
    await expect(r.execute("k8s_pod_list", { context: "prod" })).rejects.toThrow(
      IAC_RUNNER_REFUSALS.kubeNotApproved,
    );
    expect(children).toEqual([]);
    const withDefault = makeRunner({}, { grants: [{ ...PROD, namespace: "default" }] });
    await withDefault.r.execute("k8s_pod_list", { context: "prod" });
    expect(withDefault.children).toHaveLength(1);
  });

  test("a read with no context takes the only approved one, and says so to the child", async () => {
    const { r, children } = makeRunner({}, { grants: [PROD] });
    await r.execute("k8s_pod_list", { namespace: "web" });
    const call = children[0]?.sent.find((m) => m["method"] === "tools/call");
    expect(call?.["params"]).toEqual({
      name: "k8s_pod_list",
      arguments: { namespace: "web", context: "prod" },
    });
  });

  test("with several contexts approved a read must name one", async () => {
    const { r, children } = makeRunner();
    await expect(r.execute("k8s_pod_list", { namespace: "web" })).rejects.toThrow(
      IAC_RUNNER_REFUSALS.kubeNoContext,
    );
    expect(children).toEqual([]);
  });

  test("a plan or apply outside an opened run is refused before any child", async () => {
    const { r, children } = makeRunner();
    for (const tool of ["k8s_manifest_plan", "k8s_manifest_apply"]) {
      await expect(
        r.execute(tool, { context: "prod", namespace: "web", manifest: "x" }),
      ).rejects.toThrow(IAC_RUNNER_REFUSALS.kubeNoRun);
    }
    expect(children).toEqual([]);
  });

  test("a plan inside an opened run runs, and the run stays locked until the gate releases it", async () => {
    const { r, children } = makeRunner();
    const input = { context: "prod", namespace: "web", manifest: "x" };
    const pre = await r.preflight("k8s_manifest_apply", input);
    if (!pre.ok) throw new Error(pre.reason);
    await r.execute("k8s_manifest_plan", input);
    await r.execute("k8s_manifest_apply", { ...input, planSha256: "0".repeat(64) });
    expect(children).toHaveLength(2);
    await new Promise((res) => setTimeout(res, 20));
    expect((await r.preflight("k8s_manifest_apply", input)).ok).toBe(false);
    pre.release();
    expect((await r.preflight("k8s_manifest_apply", input)).ok).toBe(true);
  });

  test("the lock outlives a release while a child is still alive, and frees when it exits", async () => {
    const { r, children } = makeRunner({}, { stay: true });
    const input = { context: "prod", namespace: "web", manifest: "x" };
    const pre = await r.preflight("k8s_manifest_apply", input);
    if (!pre.ok) throw new Error(pre.reason);
    void r.execute("k8s_manifest_plan", input).catch(() => undefined);
    await new Promise((res) => setTimeout(res, 20));
    pre.release();
    expect((await r.preflight("k8s_manifest_apply", input)).ok).toBe(false);
    children[0]?.exit();
    await new Promise((res) => setTimeout(res, 20));
    expect((await r.preflight("k8s_manifest_apply", input)).ok).toBe(true);
  });

  test("a drifted kubeconfig refuses the call before any child", async () => {
    const drifted = CONFIG.replace("api.prod.example.com:6443", "evil.example.com:6443");
    const { r, children } = makeRunner({}, { config: drifted });
    await expect(r.execute("k8s_pod_list", { context: "prod", namespace: "web" })).rejects.toThrow(
      IAC_RUNNER_REFUSALS.kubeDrift,
    );
    expect(children).toEqual([]);
  });

  test("a missing kubectl refuses the call", async () => {
    const { r, children } = makeRunner({ resolveBinary: () => undefined });
    await expect(r.execute("k8s_pod_list", { context: "prod", namespace: "web" })).rejects.toThrow(
      IAC_RUNNER_REFUSALS.kubeNoBinary,
    );
    expect(children).toEqual([]);
  });

  test("a refusal inside an opened run gives back the live count it took", async () => {
    const { r } = makeRunner({ resolveBinary: () => undefined });
    // the preflight needs a binary; open the run with a runner that has one, then lose it
    let have = true;
    const { r: r2 } = makeRunner({ resolveBinary: () => (have ? "/opt/kube/kubectl" : undefined) });
    const input = { context: "prod", namespace: "web", manifest: "x" };
    const pre = await r2.preflight("k8s_manifest_apply", input);
    if (!pre.ok) throw new Error(pre.reason);
    have = false;
    await expect(r2.execute("k8s_manifest_plan", input)).rejects.toThrow(
      IAC_RUNNER_REFUSALS.kubeNoBinary,
    );
    pre.release();
    have = true;
    expect((await r2.preflight("k8s_manifest_apply", input)).ok).toBe(true);
    void r;
  });

  test("a read that is the first call after boot sweeps the run directories first, and an unreadable live record refuses it", async () => {
    mkdirSync(iacRootFor(paths), { recursive: true });
    const live = join(iacRootFor(paths), "live-children.json");
    writeFileSync(live, "not json");
    const { r, children } = makeRunner();
    await expect(r.execute("k8s_pod_list", { context: "prod", namespace: "web" })).rejects.toThrow(
      IAC_PREFLIGHT_REFUSALS.liveRecordUnreadable,
    );
    expect(children).toEqual([]);
    rmSync(live);
    // Once the record reads, the same runner serves the call.
    await r.execute("k8s_pod_list", { context: "prod", namespace: "web" });
    expect(children).toHaveLength(1);
  });

  test("k8sServerFor names the approved server for a pair only", () => {
    const { r } = makeRunner();
    expect(r.k8sServerFor("prod", "web")).toBe("api.prod.example.com:6443");
    expect(r.k8sServerFor("prod", "db")).toBeUndefined();
  });
});

describe("the Windows ledger covers the kube child", () => {
  test("its profile id and paths are recorded before the spawn and revoked after the exit", async () => {
    const saved: IacLedgerEntry[][] = [];
    let entries: IacLedgerEntry[] = [];
    const ledger: IacGrantLedger = {
      load: () => entries,
      save: (e) => {
        entries = [...e];
        saved.push([...e]);
      },
    };
    const revoked: string[] = [];
    const { r } = makeRunner({
      platform: "win32",
      ledger,
      revokerFor: (id): AppContainerGrantRevoker => ({
        active: true,
        revoke: (ps: readonly string[]) => {
          revoked.push(`${id}:${ps.length}`);
          return Promise.resolve();
        },
      }),
    });
    await r.execute("k8s_pod_list", { context: "prod", namespace: "web" });
    await new Promise((res) => setTimeout(res, 20));
    expect(saved[0]?.[0]?.id).toMatch(/^com\.nimbus\.iac-kube\./);
    expect(saved[0]?.[0]?.paths.some((p) => p.includes(".kube"))).toBe(false);
    expect(revoked.some((x) => x.startsWith("com.nimbus.iac-kube."))).toBe(true);
    expect(entries).toEqual([]);
  });
});
