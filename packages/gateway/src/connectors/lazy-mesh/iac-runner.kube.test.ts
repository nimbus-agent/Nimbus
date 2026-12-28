import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  buildIacProfile,
  IAC_RUNNER_REFUSALS,
  iacProfileId,
  iacRoutedKeys,
  installReads,
  KUBE_TOOL_PROFILE,
  routeIacTools,
} from "./iac-runner.ts";
import { CONFIG, setupIacRunnerKubeTests } from "./testing/iac-runner.kube.test-helpers.ts";

const { makeRunner } = setupIacRunnerKubeTests();

const sorted = (xs: readonly string[]): string[] => [...xs].sort();

describe("buildIacProfile: the kube profile", () => {
  const base = {
    kind: "kube" as const,
    runId: "r1",
    clouds: [],
    net: [],
    installTrees: ["/opt/kube/kubectl"],
    scratchDir: "/root/scratch/c",
    server: "api.prod.example.com:6443",
    context: "prod",
    kubeconfigFile: "/root/kube/c/config",
  };

  test.each(["linux", "darwin", "win32"] as const)(
    "%s: network is the one server, write is exactly the scratch directory",
    (platform) => {
      const p = buildIacProfile({ ...base, platform });
      const perms = p.manifest.permissions;
      expect(perms.network).toEqual(["api.prod.example.com:6443"]);
      expect(p.manifest.ownerConfiguredNetwork).toEqual(["api.prod.example.com:6443"]);
      // Pinned: the ONLY writable path. No owner directory, no kubeconfig directory.
      expect(perms.filesystem.write).toEqual(["/root/scratch/c"]);
      expect(p.manifest.canonicalWritePaths).toEqual(["/root/scratch/c"]);
      // read = (declared reads) UNION (writes)
      expect(sorted(perms.filesystem.read)).toEqual(
        sorted(["/opt/kube/kubectl", "/root/kube/c", "/root/scratch/c"]),
      );
      expect(p.manifest.firstPartyWildcardHosts).toBeUndefined();
      expect(p.manifest.id).toBe("com.nimbus.iac-kube.r1");
    },
  );

  test("the environment is exactly the four variables, and no cloud credential", () => {
    const p = buildIacProfile({ ...base, platform: "linux" });
    expect(sorted(Object.keys(p.env))).toEqual(
      sorted(["KUBECONFIG", "KUBE_CONTEXT", "NIMBUS_CONNECTOR_SCRATCH_DIR", "KUBECACHEDIR"]),
    );
    expect(p.env["KUBECONFIG"]).toBe("/root/kube/c/config");
    expect(p.env["KUBE_CONTEXT"]).toBe("prod");
    expect(p.env["KUBECACHEDIR"]).toBe(join("/root/scratch/c", "cache"));
    expect(Object.keys(p.env).some((k) => k.startsWith("AWS_") || k.startsWith("TF_"))).toBe(false);
  });

  test("the owner's kubeconfig directory is never granted", () => {
    const p = buildIacProfile({ ...base, platform: "linux" });
    const { read, write } = p.manifest.permissions.filesystem;
    for (const path of [...read, ...write]) expect(path).not.toContain(".kube");
  });

  test("the id is new for every run", () => {
    expect(iacProfileId("kube", "a")).not.toBe(iacProfileId("kube", "b"));
    expect(iacProfileId("kube", "a")).toBe("com.nimbus.iac-kube.a");
  });

  test("kubectl is granted as the file only, never a system directory (Windows: install-reads.win32)", () => {
    const env = { homeDir: "/home/me", tmpDir: "/tmp", protectedRoots: [] as string[] };
    expect(installReads("/opt/k/bin/kubectl", "linux", "kubectl", env)).toEqual([
      "/opt/k/bin/kubectl",
    ]);
    expect(installReads("/usr/local/bin/kubectl", "linux", "kubectl", env)).toEqual([]);
  });
});

describe("routing", () => {
  test("all nine kubernetes tools are routed; the keys are in iacRoutedKeys", () => {
    expect(Object.keys(KUBE_TOOL_PROFILE).sort()).toEqual([
      "k8s_deployment_get",
      "k8s_deployment_list",
      "k8s_deployment_scale",
      "k8s_event_list",
      "k8s_manifest_apply",
      "k8s_manifest_plan",
      "k8s_pod_delete",
      "k8s_pod_list",
      "k8s_rollout_restart",
    ]);
    const keys = iacRoutedKeys();
    for (const id of Object.keys(KUBE_TOOL_PROFILE)) {
      expect(keys).toContain(`kubernetes_${id}`);
    }
  });

  test("routeIacTools overrides only the kubernetes keys the listing carries", async () => {
    const { r, children } = makeRunner();
    const merged: Record<string, { execute?: (i: unknown) => Promise<unknown> }> = {
      kubernetes_k8s_pod_list: { execute: async () => "original" },
      kubernetes_other: { execute: async () => "stays" },
    };
    routeIacTools(merged, r);
    expect(Object.keys(merged)).toEqual(["kubernetes_k8s_pod_list", "kubernetes_other"]);
    await merged["kubernetes_k8s_pod_list"]?.execute?.({ context: "prod", namespace: "web" });
    expect(children).toHaveLength(1);
    expect(await merged["kubernetes_other"]?.execute?.({})).toBe("stays");
  });
});

describe("preflight of the Kubernetes apply", () => {
  const INPUT = { context: "prod", namespace: "web", manifest: "x" };

  test("an approved pair passes and holds its lock until released", async () => {
    const { r } = makeRunner();
    const first = await r.preflight("k8s_manifest_apply", INPUT);
    expect(first.ok).toBe(true);
    const second = await r.preflight("k8s_manifest_apply", INPUT);
    expect(second).toEqual({ ok: false, reason: IAC_RUNNER_REFUSALS.kubeBusy });
    if (first.ok) first.release();
    expect((await r.preflight("k8s_manifest_apply", INPUT)).ok).toBe(true);
  });

  test("another pair is not blocked by the lock (the key is context NUL namespace)", async () => {
    const { r } = makeRunner();
    expect((await r.preflight("k8s_manifest_apply", INPUT)).ok).toBe(true);
    expect((await r.preflight("k8s_manifest_apply", { ...INPUT, context: "stage" })).ok).toBe(true);
  });

  test.each([
    ["an unapproved namespace", { ...INPUT, namespace: "db" }],
    ["an unapproved context", { ...INPUT, context: "dev" }],
    ["a context that is not text", { ...INPUT, context: 5 }],
    ["no namespace", { context: "prod" }],
  ])("%s is refused with the fixed text and no child", async (_n, input) => {
    const { r, children } = makeRunner();
    expect(await r.preflight("k8s_manifest_apply", input)).toEqual({
      ok: false,
      reason: IAC_RUNNER_REFUSALS.kubeNotApproved,
    });
    expect(children).toEqual([]);
  });

  test("a refusal gives the lock back", async () => {
    const { r } = makeRunner({ resolveBinary: () => undefined });
    expect(await r.preflight("k8s_manifest_apply", INPUT)).toEqual({
      ok: false,
      reason: IAC_RUNNER_REFUSALS.kubeNoBinary,
    });
    const free = makeRunner();
    expect((await free.r.preflight("k8s_manifest_apply", INPUT)).ok).toBe(true);
    // the same runner: the lock is gone after the missing-binary refusal
    const again = await r.preflight("k8s_manifest_apply", INPUT);
    expect(again).toEqual({ ok: false, reason: IAC_RUNNER_REFUSALS.kubeNoBinary });
  });

  test("a kubeconfig whose server drifted from the approval is refused", async () => {
    const drifted = CONFIG.replace("api.prod.example.com:6443", "evil.example.com:6443");
    const { r } = makeRunner({}, { config: drifted });
    expect(await r.preflight("k8s_manifest_apply", INPUT)).toEqual({
      ok: false,
      reason: IAC_RUNNER_REFUSALS.kubeDrift,
    });
  });

  test("an unreadable kubeconfig is drift, a throw is drift too", async () => {
    const { r } = makeRunner({
      kubeconfigPath: () => Promise.reject(new Error("vault locked")),
    });
    expect(await r.preflight("k8s_manifest_apply", INPUT)).toEqual({
      ok: false,
      reason: IAC_RUNNER_REFUSALS.kubeDrift,
    });
  });

  test("a stopped runner refuses", async () => {
    const { r } = makeRunner();
    await r.stop();
    expect(await r.preflight("k8s_manifest_apply", INPUT)).toMatchObject({ ok: false });
  });
});
