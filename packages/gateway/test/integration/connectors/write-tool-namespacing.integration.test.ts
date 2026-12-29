/**
 * I26 wire contract: a federated invoke executes a tool by the key `@mastra/mcp`'s
 * `MCPClient.listTools()` gives it — `<server>_<tool>` — because `withConnectorSession` looks the
 * requested id up in that map verbatim. So the I26 predicate has to refuse a write in THAT form.
 *
 * Every unit test of the session/transport layer fakes the tool map with BARE ids
 * (`{ snowflake_list: ... }`), which is how the predicate came to match only bare ids: the one form
 * a real session cannot execute. This spawns REAL connectors through the gateway's own
 * `connectorSpawn`, lists them through a REAL `MCPClient` keyed the way the production spawners key
 * them, and checks the predicate against the keys a session actually holds. If the namespacing
 * scheme ever changes (a `.` separator, say), the prefix assertion fails here first. The I26
 * code-execution predicate gets the same check on the same keys, and the source-text census its
 * sync guard relies on is compared with what the real process-capable connectors list.
 *
 * The listing runs in a CHILD process (`test/fixtures/session-tool-keys-probe.ts`): other test
 * files `mock.module("@mastra/mcp")` with bare-keyed fakes, and in the one-process whole-repo run a
 * client imported here would be one of them. The prefix assertion is what caught that, in-process.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isConnectorCodeExecutionToolId } from "../../../src/connectors/connector-code-execution-tool-ids.ts";
import {
  isConnectorWriteOrPrepareToolId,
  isConnectorWriteToolId,
} from "../../../src/connectors/connector-write-registry.ts";
import { PREPARE_TOOL_IDS } from "../../../src/connectors/connector-writes/prepare-tools.ts";
import { scanProcessSpawningConnectors } from "../../../src/connectors/testing/connector-process-spawns.ts";
import {
  installedConnectorsPackageRoot,
  readConnectorPackageSources,
} from "../../../src/connectors/testing/connector-write-registrations.ts";
import { extensionProcessEnv } from "../../../src/extensions/spawn-env.ts";

/** Package id → the server key the production spawner registers it under. */
const CONNECTORS = [
  { pkg: "aws", server: "aws" },
  { pkg: "kubernetes", server: "kubernetes" },
  { pkg: "slack", server: "slack" },
  { pkg: "github-actions", server: "github_actions" }, // a key that itself contains `_`
  { pkg: "iac", server: "iac" }, // the code-execution half: its reads run caller-directed code
  { pkg: "azure", server: "azure" }, // az → `.cmd` on Windows: its read is refused as code execution
  { pkg: "gcp", server: "gcp" }, // gcloud → `.cmd` on Windows: its read is refused too
  // Connectors 0.10.0 (D3b): the deploy triggers and mobile release. Plain HTTPS connectors: no
  // process, no code execution; each lists its tools with no credential (read at call time).
  { pkg: "vercel", server: "vercel" },
  { pkg: "netlify", server: "netlify" },
  { pkg: "bitrise", server: "bitrise" },
  { pkg: "codemagic", server: "codemagic" },
  { pkg: "testflight", server: "testflight" },
  { pkg: "firebase", server: "firebase" },
] as const;

const PROBE = join(import.meta.dir, "..", "..", "fixtures", "session-tool-keys-probe.ts");
const MARKER = "SESSION_TOOL_KEYS ";

// No real profile reaches the children: listing tools needs no credentials, so every home and
// temp directory points at a throwaway one.
const sandboxHome = mkdtempSync(join(tmpdir(), "nimbus-i26-wire-"));
const childEnv = extensionProcessEnv(
  Object.fromEntries(
    ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TMPDIR", "TEMP", "TMP"].map((k) => [
      k,
      sandboxHome,
    ]),
  ),
);

afterAll(() => {
  rmSync(sandboxHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** Run the probe and return each package's session tool keys. */
async function sessionKeysByPackage(): Promise<Record<string, string[]>> {
  const proc = Bun.spawn(
    [process.execPath, PROBE, ...CONNECTORS.map((c) => `${c.pkg}=${c.server}`)],
    { env: childEnv, stdout: "pipe", stderr: "pipe", windowsHide: true },
  );
  const deadline = setTimeout(() => proc.kill(), 100_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, `probe exited ${String(code)}: ${stderr}`).toBe(0);
    const line = stdout.split("\n").find((l) => l.startsWith(MARKER));
    expect(line, `probe printed no result: ${stdout}\n${stderr}`).toBeDefined();
    return JSON.parse((line ?? "").slice(MARKER.length)) as Record<string, string[]>;
  } finally {
    clearTimeout(deadline);
  }
}

/** One probe for the whole file: it spawns a process per connector, so it runs once and is shared. */
let probed: Promise<Record<string, string[]>> | undefined;
function probedKeys(): Promise<Record<string, string[]>> {
  probed ??= sessionKeysByPackage();
  return probed;
}

describe("I26 — the predicate refuses a write in the form a federated session executes it", () => {
  test("namespacing never changes the verdict, on the keys real connectors list", async () => {
    const keysByPackage = await probedKeys();
    const refused: string[] = [];
    for (const { pkg, server } of CONNECTORS) {
      const keys = keysByPackage[pkg] ?? [];
      expect(keys.length, `${pkg} listed no tools`).toBeGreaterThan(0);
      for (const key of keys) {
        expect(
          key.startsWith(`${server}_`),
          `${key}: tools are no longer keyed <server>_<tool>`,
        ).toBe(true);
        const bare = key.slice(server.length + 1);
        // Both directions: a namespaced write is refused (no bypass), a namespaced read is not
        // (no over-blocking).
        expect(isConnectorWriteToolId(key), key).toBe(isConnectorWriteToolId(bare));
        if (isConnectorWriteToolId(key)) refused.push(key);
      }
    }
    // Non-vacuity: a predicate that refused nothing would satisfy the equality above.
    expect(refused).toEqual(
      expect.arrayContaining([
        "aws_aws_ec2_instance_stop",
        "aws_aws_ecs_service_update",
        "kubernetes_k8s_pod_delete",
        // Connectors 0.9.0 (D2): the change-set discard is a write, and so is D3's manifest apply.
        "iac_iac_cloudformation_changeset_discard",
        "kubernetes_k8s_manifest_apply",
        "slack_slack_message_post_dm",
        "slack_slack_chat_post", // a gate-confined write (D17), refused through its gate's set
        "github_actions_gha_run_trigger",
        // Connectors 0.10.0 (D3b): the seven deploy and mobile-release writes, namespaced.
        "vercel_vercel_deployment_redeploy",
        "vercel_vercel_deployment_promote",
        "netlify_netlify_build_trigger",
        "bitrise_bitrise_build_trigger",
        "codemagic_codemagic_build_trigger",
        "testflight_testflight_build_distribute",
        "firebase_firebase_app_distribution_distribute",
      ]),
    );
  }, 120_000);
});

describe("I54 — a prepare tool is refused to a federated peer in the form a session executes it", () => {
  test("every prepare id a real connector lists is refused, bare and namespaced; the composed predicate is the only one that sees it", async () => {
    const keysByPackage = await probedKeys();
    const listed: string[] = [];
    for (const { pkg, server } of CONNECTORS) {
      for (const key of keysByPackage[pkg] ?? []) {
        const bare = key.slice(server.length + 1);
        expect(isConnectorWriteOrPrepareToolId(key), key).toBe(
          isConnectorWriteOrPrepareToolId(bare),
        );
        if ([...PREPARE_TOOL_IDS].includes(bare)) {
          listed.push(key);
          expect(isConnectorWriteOrPrepareToolId(key), key).toBe(true);
          expect(isConnectorWriteOrPrepareToolId(bare), bare).toBe(true);
          // A prepare tool is not a write: only the composed predicate refuses it.
          expect(isConnectorWriteToolId(key), key).toBe(false);
        }
      }
    }
    // Every prepare id of the iac and kubernetes connectors that the seven real processes list.
    expect(listed.sort()).toEqual([
      "iac_iac_cloudformation_changeset_create",
      "iac_iac_terraform_destroy_plan",
      "iac_iac_terraform_plan",
      "iac_iac_terraform_plan_refresh_only",
      "iac_iac_terraform_show_json",
      "kubernetes_k8s_manifest_plan",
    ]);
  }, 120_000);
});

describe("I26 — the code-execution refusal holds in the form a federated session executes it", () => {
  test("namespacing never changes the verdict; the iac tools and the az/gcloud reads are refused", async () => {
    const keysByPackage = await probedKeys();
    const refused: string[] = [];
    for (const { pkg, server } of CONNECTORS) {
      for (const key of keysByPackage[pkg] ?? []) {
        const bare = key.slice(server.length + 1);
        expect(isConnectorCodeExecutionToolId(key), key).toBe(isConnectorCodeExecutionToolId(bare));
        if (isConnectorCodeExecutionToolId(key)) refused.push(key);
      }
    }
    // Exactly these, out of every key seven real connectors list: no bypass, and no over-blocking.
    // The iac nine take a caller-named directory. Terraform evaluates it (D2 added the destroy plan
    // and `show -json`, which load the directory's providers; connectors 0.21.0 the init, which
    // fetches and installs them), and the Pulumi up is always refused; a CloudFormation change set
    // and the Kubernetes dry run run remotely and are prepare tools, refused by the composed
    // predicate instead; the az/gcloud reads reach a `.cmd` wrapper's argv on Windows. (azure/gcp writes are refused by the WRITE predicate, asserted above.)
    expect(refused.sort()).toEqual([
      "azure_azure_aks_node_pool_get",
      "azure_azure_app_service_list",
      "gcp_gcp_cloud_run_service_list",
      "gcp_gcp_gke_workload_get",
      "iac_iac_pulumi_up",
      "iac_iac_terraform_apply",
      "iac_iac_terraform_apply_refresh_only",
      "iac_iac_terraform_destroy",
      "iac_iac_terraform_destroy_plan",
      "iac_iac_terraform_init",
      "iac_iac_terraform_plan",
      "iac_iac_terraform_plan_refresh_only",
      "iac_iac_terraform_show_json",
    ]);
  }, 120_000);

  test("the census of process-capable connectors derives exactly what their real processes list", async () => {
    // The sync guard (`connector-code-execution-sync.test.ts`) reads tool ids from source text;
    // this ties that derivation to what real connector processes actually register.
    const keysByPackage = await probedKeys();
    const census = scanProcessSpawningConnectors(
      readConnectorPackageSources(installedConnectorsPackageRoot()),
    );
    const checked: string[] = [];
    for (const { pkg, server } of CONNECTORS) {
      const derived = census.connectors.find((c) => c.id === pkg);
      if (derived === undefined) continue; // slack, github-actions: they cannot start a process
      const listed = (keysByPackage[pkg] ?? []).map((k) => k.slice(server.length + 1));
      expect([...derived.toolIds].sort(), pkg).toEqual(listed.sort());
      checked.push(pkg);
    }
    expect(checked).toEqual(expect.arrayContaining(["aws", "kubernetes", "iac"]));
  }, 120_000);
});
