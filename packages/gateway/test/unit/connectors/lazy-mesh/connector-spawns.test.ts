// Trackers, source hosts, CI, Kubernetes and the phase-3 bundle. The other spawners of
// connector-spawns.ts are in the `connector-spawns.*.test.ts` files beside this one.
import { describe, expect, test } from "bun:test";

import {
  ensureAwsMcp,
  ensureBitbucketMcp,
  ensureCircleciMcp,
  ensureGithubMcp,
  ensureGitlabMcp,
  ensureJenkinsMcp,
  ensureKubernetesMcp,
  ensureLinearMcp,
  ensurePagerdutyMcp,
  ensurePhase3BundleMcp,
} from "../../../../src/connectors/lazy-mesh/connector-spawns.ts";
import { LAZY_MESH } from "../../../../src/connectors/lazy-mesh/keys.ts";
import {
  capturedClients,
  captureMcpClients,
  expectBaselineHostEnv,
  expectNoProcessEnvLeak,
  makeCtx,
  spawnedNetworkHosts,
} from "./connector-spawns.test-helpers.ts";

captureMcpClients();

type TestVault = ReturnType<typeof makeCtx>["vault"];

async function setAwsKeys(vault: TestVault): Promise<void> {
  await vault.set("aws.access_key_id", "AKIATEST");
  await vault.set("aws.secret_access_key", "secret_test");
  await vault.set("aws.default_region", "us-east-1");
}

async function setAzureKeys(vault: TestVault): Promise<void> {
  await vault.set("azure.tenant_id", "azure_tenant_test");
  await vault.set("azure.client_id", "azure_client_test");
  await vault.set("azure.client_secret", "azure_secret_test");
}

describe("ensureLinearMcp", () => {
  test("missing linear.api_key → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureLinearMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
    expect(calls.bumpToolsEpoch).toBe(0);
  });

  test("api_key present → spawn linear MCP with scoped env (I1)", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("linear.api_key", "lin_test_key");
    await ensureLinearMcp(ctx);

    expect(calls.setLazyClient).toHaveLength(1);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.linear);
    expect(calls.bumpToolsEpoch).toBe(1);
    expect(calls.scheduleLazyDisconnect).toContain(LAZY_MESH.linear);

    expect(capturedClients).toHaveLength(1);
    const linearSpec = capturedClients[0]?.servers["linear"];
    expect(linearSpec?.command).toBe(process.execPath);
    expect(linearSpec?.args[0]).toMatch(/[\\/]packages[\\/]gateway[\\/]src[\\/]index\.ts$/);
    expect(linearSpec?.args[1]).toBe("__nimbus-sandbox");
    // The inner command is the gateway re-executing itself in its connector role.
    expect(linearSpec?.args[2]).toBe(process.execPath);
    expect(linearSpec?.args[3]).toMatch(/[\\/]packages[\\/]gateway[\\/]src[\\/]index\.ts$/);
    expect(linearSpec?.args[4]).toBe("__nimbus-connector");
    expect(linearSpec?.args[5]).toBe("linear");
    expect(linearSpec?.env["LINEAR_API_KEY"]).toBe("lin_test_key");
    expect(linearSpec?.env["NIMBUS_SANDBOX_POLICY_JSON"]).toBeDefined();
    expectNoProcessEnvLeak(linearSpec?.env ?? {});
    expectBaselineHostEnv(linearSpec?.env ?? {});
  });

  test("already running → no double-spawn", async () => {
    const { ctx, calls, vault } = makeCtx({ existingClient: true });
    await vault.set("linear.api_key", "lin_test_key");
    await ensureLinearMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
    expect(calls.scheduleLazyDisconnect).toContain(LAZY_MESH.linear);
  });

  test("blank api_key → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("linear.api_key", "");
    await ensureLinearMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensurePagerdutyMcp", () => {
  test("missing api_token → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensurePagerdutyMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("api_token present → spawn with scoped env", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("pagerduty.api_token", "pd_test_key");
    await ensurePagerdutyMcp(ctx);
    const spec = capturedClients[0]?.servers["pagerduty"];
    expect(spec?.env["PAGERDUTY_API_TOKEN"]).toBe("pd_test_key");
    expectNoProcessEnvLeak(spec?.env ?? {});
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.pagerduty);
  });

  test("whitespace-only api_token → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("pagerduty.api_token", "   ");
    await ensurePagerdutyMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("api_token is trimmed before injection", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("pagerduty.api_token", "  pd_token_with_spaces  ");
    await ensurePagerdutyMcp(ctx);
    const spec = capturedClients[0]?.servers["pagerduty"];
    expect(spec?.env["PAGERDUTY_API_TOKEN"]).toBe("pd_token_with_spaces");
  });

  test("already running → no double-spawn", async () => {
    const { ctx, calls, vault } = makeCtx({ existingClient: true });
    await vault.set("pagerduty.api_token", "pd_test_key");
    await ensurePagerdutyMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureCircleciMcp", () => {
  test("missing api_token → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureCircleciMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("api_token present → spawn with trimmed token", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("circleci.api_token", "  cci_token  ");
    await ensureCircleciMcp(ctx);
    const spec = capturedClients[0]?.servers["circleci"];
    expect(spec?.env["CIRCLECI_API_TOKEN"]).toBe("cci_token");
    expectNoProcessEnvLeak(spec?.env ?? {});
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("circleci.api_token", "cci_token");
    await ensureCircleciMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureGithubMcp", () => {
  test("missing github.pat → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureGithubMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("github.pat present → spawn github + github_actions with scoped env", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("github.pat", "ghp_test");
    await ensureGithubMcp(ctx);

    expect(calls.setLazyClient).toHaveLength(1);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.github);
    const servers = capturedClients[0]?.servers ?? {};

    expect(servers["github"]?.env["GITHUB_PAT"]).toBe("ghp_test");
    expect(servers["github_actions"]?.env["GITHUB_PAT"]).toBe("ghp_test");
    expect(servers["github"]?.command).toBe(process.execPath);
    expect(servers["github_actions"]?.command).toBe(process.execPath);
    expect(servers["github"]?.args[1]).toBe("__nimbus-sandbox");
    expect(servers["github_actions"]?.args[1]).toBe("__nimbus-sandbox");
    // The sandboxed command is the gateway re-executing itself in its connector role, with the
    // connector id as the final argument — never a path into a source tree the binary lacks.
    expect(servers["github"]?.args[4]).toBe("__nimbus-connector");
    expect(servers["github"]?.args[5]).toBe("github");
    expect(servers["github_actions"]?.args[4]).toBe("__nimbus-connector");
    expect(servers["github_actions"]?.args[5]).toBe("github-actions");
    expect(servers["github"]?.env["NIMBUS_SANDBOX_POLICY_JSON"]).toBeDefined();
    expect(servers["github_actions"]?.env["NIMBUS_SANDBOX_POLICY_JSON"]).toBeDefined();
    expectNoProcessEnvLeak(servers["github"]?.env ?? {});
    expectNoProcessEnvLeak(servers["github_actions"]?.env ?? {});
  });

  test("only github_actions carries a wildcard host, on the wire", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("github.pat", "ghp_test");
    await ensureGithubMcp(ctx);
    const servers = capturedClients[0]?.servers ?? {};
    const wild = (id: string): unknown =>
      (
        JSON.parse(servers[id]?.env["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}") as {
          firstPartyWildcardHosts?: string[];
        }
      ).firstPartyWildcardHosts;
    expect(wild("github_actions")).toEqual(["*.blob.core.windows.net"]);
    expect(wild("github")).toBeUndefined();
  });

  test("blank github.pat → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("github.pat", "");
    await ensureGithubMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("github.pat", "ghp_test");
    await ensureGithubMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureGitlabMcp", () => {
  test("missing pat → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureGitlabMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("pat present, no api_base → spawn with default base", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("gitlab.pat", "glpat_test");
    await ensureGitlabMcp(ctx);
    const env = capturedClients[0]?.servers["gitlab"]?.env;
    expect(env?.["GITLAB_PAT"]).toBe("glpat_test");
    expect(env).not.toHaveProperty("GITLAB_API_BASE_URL");
    expectNoProcessEnvLeak(env ?? {});
  });

  test("pat + api_base present → both injected; trailing slash stripped", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("gitlab.pat", "glpat_test");
    await vault.set("gitlab.api_base", "https://gitlab.example.com/api/v4/");
    await ensureGitlabMcp(ctx);
    const env = capturedClients[0]?.servers["gitlab"]?.env;
    expect(env?.["GITLAB_PAT"]).toBe("glpat_test");
    expect(env?.["GITLAB_API_BASE_URL"]).toBe("https://gitlab.example.com/api/v4");
  });

  test("a self-managed api_base host joins the sandbox allowlist beside gitlab.com (#1533)", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("gitlab.pat", "glpat_test");
    await vault.set("gitlab.api_base", "https://gitlab.example.com/api/v4/");
    await ensureGitlabMcp(ctx);
    const hosts = spawnedNetworkHosts("gitlab");
    expect(hosts).toContain("gitlab.example.com");
    expect(hosts).toContain("gitlab.com");
  });

  test("no api_base → the static allowlist, unchanged", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("gitlab.pat", "glpat_test");
    await ensureGitlabMcp(ctx);
    expect(spawnedNetworkHosts("gitlab")).toEqual(["gitlab.com"]);
  });

  test("blank pat → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("gitlab.pat", "");
    await ensureGitlabMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("gitlab.pat", "glpat_test");
    await ensureGitlabMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureBitbucketMcp", () => {
  test("missing both → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureBitbucketMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("missing username → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("bitbucket.app_password", "secret");
    await ensureBitbucketMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("missing app_password → no spawn", async () => {
    const { ctx, calls, vault } = makeCtx();
    await vault.set("bitbucket.username", "user");
    await ensureBitbucketMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("both present → spawn with scoped env", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("bitbucket.username", "alice");
    await vault.set("bitbucket.app_password", "bb_secret");
    await ensureBitbucketMcp(ctx);
    const env = capturedClients[0]?.servers["bitbucket"]?.env;
    expect(env?.["BITBUCKET_USERNAME"]).toBe("alice");
    expect(env?.["BITBUCKET_APP_PASSWORD"]).toBe("bb_secret");
    expectNoProcessEnvLeak(env ?? {});
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("bitbucket.username", "alice");
    await vault.set("bitbucket.app_password", "bb_secret");
    await ensureBitbucketMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureJenkinsMcp", () => {
  test("missing any of base_url/username/api_token → no spawn", async () => {
    const cases = [
      { base: "", user: "u", token: "t" },
      { base: "https://j.local", user: "", token: "t" },
      { base: "https://j.local", user: "u", token: "" },
    ];
    for (const c of cases) {
      const { ctx, calls, vault } = makeCtx();
      await vault.set("jenkins.base_url", c.base);
      await vault.set("jenkins.username", c.user);
      await vault.set("jenkins.api_token", c.token);
      await ensureJenkinsMcp(ctx);
      expect(calls.setLazyClient).toHaveLength(0);
    }
  });

  test("all three present → spawn with trimmed values and stripped trailing slash", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("jenkins.base_url", "  https://jenkins.example.com/  ");
    await vault.set("jenkins.username", "  ops  ");
    await vault.set("jenkins.api_token", "  jenkins_tok  ");
    await ensureJenkinsMcp(ctx);
    const env = capturedClients[0]?.servers["jenkins"]?.env;
    expect(env?.["JENKINS_BASE_URL"]).toBe("https://jenkins.example.com");
    expect(env?.["JENKINS_USERNAME"]).toBe("ops");
    expect(env?.["JENKINS_API_TOKEN"]).toBe("jenkins_tok");
    expectNoProcessEnvLeak(env ?? {});
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("jenkins.base_url", "https://jenkins.example.com");
    await vault.set("jenkins.username", "ops");
    await vault.set("jenkins.api_token", "jenkins_tok");
    await ensureJenkinsMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });

  test("the configured server's host is the one host on jenkins' otherwise-empty allowlist", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("jenkins.base_url", "https://jenkins.example.com/");
    await vault.set("jenkins.username", "ops");
    await vault.set("jenkins.api_token", "jenkins_tok");
    await ensureJenkinsMcp(ctx);
    expect(spawnedNetworkHosts("jenkins")).toEqual(["jenkins.example.com"]);
  });

  test("an unparseable base_url still spawns but adds no host to the allowlist", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("jenkins.base_url", "not a url");
    await vault.set("jenkins.username", "ops");
    await vault.set("jenkins.api_token", "jenkins_tok");
    await ensureJenkinsMcp(ctx);
    expect(capturedClients[0]?.servers["jenkins"]?.env["JENKINS_BASE_URL"]).toBe("not a url");
    expect(spawnedNetworkHosts("jenkins")).toEqual([]);
  });
});

describe("ensureKubernetesMcp", () => {
  test("missing kubeconfig → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureKubernetesMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("kubeconfig present, no context → spawn with KUBECONFIG only", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("kubernetes.kubeconfig", "/home/u/.kube/config");
    await ensureKubernetesMcp(ctx);
    const env = capturedClients[0]?.servers["kubernetes"]?.env;
    expect(env?.["KUBECONFIG"]).toBe("/home/u/.kube/config");
    expect(env).not.toHaveProperty("KUBE_CONTEXT");
    expectNoProcessEnvLeak(env ?? {});
  });

  test("kubeconfig + context → both injected", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("kubernetes.kubeconfig", "/home/u/.kube/config");
    await vault.set("kubernetes.context", "prod-cluster");
    await ensureKubernetesMcp(ctx);
    const env = capturedClients[0]?.servers["kubernetes"]?.env;
    expect(env?.["KUBECONFIG"]).toBe("/home/u/.kube/config");
    expect(env?.["KUBE_CONTEXT"]).toBe("prod-cluster");
  });

  test("kubeconfig whitespace-trimmed", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("kubernetes.kubeconfig", "  /home/u/.kube/config  ");
    await ensureKubernetesMcp(ctx);
    const env = capturedClients[0]?.servers["kubernetes"]?.env;
    expect(env?.["KUBECONFIG"]?.trim()).toBe("/home/u/.kube/config");
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("kubernetes.kubeconfig", "/home/u/.kube/config");
    await ensureKubernetesMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensurePhase3BundleMcp", () => {
  test("no Phase 3 vault keys → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensurePhase3BundleMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("AWS keys alone → no spawn: AWS has a slot of its own", async () => {
    const { ctx, calls, vault } = makeCtx();
    await setAwsKeys(vault);
    await ensurePhase3BundleMcp(ctx);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("Azure keys present → azure server in the bundle with scoped env", async () => {
    const { ctx, calls, vault } = makeCtx();
    await setAzureKeys(vault);
    await ensurePhase3BundleMcp(ctx);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.phase3Bundle);
    const env = capturedClients[0]?.servers["azure"]?.env ?? {};
    expect(env["AZURE_CLIENT_SECRET"]).toBe("azure_secret_test");
    expectNoProcessEnvLeak(env);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await setAzureKeys(vault);
    await ensurePhase3BundleMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });
});

describe("ensureAwsMcp", () => {
  test("AWS keys present → the AWS servers in their slot with scoped env", async () => {
    const { ctx, calls, vault } = makeCtx();
    await setAwsKeys(vault);
    await ensureAwsMcp(ctx);
    expect(calls.setLazyClient[0]?.key).toBe(LAZY_MESH.aws);
    const servers = capturedClients[0]?.servers ?? {};
    expect(Object.keys(servers)).toEqual(["aws", "athena", "cloudwatch", "sagemaker"]);
    const env = servers["aws"]?.env ?? {};
    expect(env["AWS_ACCESS_KEY_ID"]).toBe("AKIATEST");
    expect(env["AWS_SECRET_ACCESS_KEY"]).toBe("secret_test");
    expect(env["AWS_DEFAULT_REGION"]).toBe("us-east-1");
    expectNoProcessEnvLeak(env);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await setAwsKeys(vault);
    await ensureAwsMcp(ctx);
    expect(capturedClients).toHaveLength(0);
  });
});
