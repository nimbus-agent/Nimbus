/**
 * I26 sync guard for the code-execution half: every tool a federated peer could use to run
 * caller-directed code on the trust anchor is refused at the invoke gate.
 *
 * `CONNECTOR_CODE_EXECUTION_TOOL_IDS` is a hand-maintained list, and nothing upstream marks a tool
 * as running code: `iac_terraform_plan` and `iac_pulumi_preview` are plain READ registrations that
 * evaluate the directory a caller names. So this checks the list against the INSTALLED connectors
 * package in both directions. Every listed id must still be registered there (a rename cannot leave
 * the list naming nothing). And every connector that can start a process or evaluate code at all —
 * derived from its source, see `./testing/connector-process-spawns.ts` — must appear in the review
 * below, with each tool it registers refused as code execution, refused as a write, or reviewed as
 * a read whose caller-supplied values cannot select code. A connector that newly gains the
 * capability, or a new tool in one that has it, fails here until someone decides.
 *
 * Stated bound: a tool of a connector WITHOUT the capability cannot start a process from its own
 * code, so it is not reviewed here; a third-party package that spawns internally, and a capability
 * reached by reflection, are outside the scan (see the helper's module comment).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { isReadOnlyToolId } from "../share/read-tool-registry.ts";
import {
  CONNECTOR_CODE_EXECUTION_TOOL_IDS,
  isConnectorCodeExecutionToolId,
} from "./connector-code-execution-tool-ids.ts";
import {
  isConnectorWriteOrPrepareToolId,
  isConnectorWriteToolId,
} from "./connector-write-registry.ts";
import { scanProcessSpawningConnectors } from "./testing/connector-process-spawns.ts";
import {
  installedConnectorsPackageRoot,
  readConnectorPackageSources,
} from "./testing/connector-write-registrations.ts";

const SCAN = scanProcessSpawningConnectors(
  readConnectorPackageSources(installedConnectorsPackageRoot()),
);

/**
 * The Azure reads of connectors 0.29.0 that call the ARM REST API over HTTPS rather than `az`. They are
 * reviewed reads (so a before-state read and a share replay may use them), unlike every other read of
 * the four `az` / `gcloud` connectors.
 */
const AZURE_REST_READS = [
  "azure_advisor_cost_recommendation_list",
  "azure_advisor_recommendation_get",
  "azure_budget_get",
  "azure_budget_list",
  "azure_cost_list",
] as const;

/**
 * The GCP reads of connectors 0.30.0 that call Google's REST APIs over HTTPS rather than `gcloud`.
 * Reviewed reads for the same reason as {@link AZURE_REST_READS}.
 */
const GCP_REST_READS = [
  "gcp_budget_get",
  "gcp_budget_list",
  "gcp_cost_list",
  "gcp_cost_recommendation_list",
  "gcp_recommendation_get",
] as const;

/** The REST reads of a `.cmd`-wrapper connector, which are exempt from its read refusal. */
const REST_READS: Readonly<Record<string, readonly string[]>> = {
  azure: AZURE_REST_READS,
  gcp: GCP_REST_READS,
};

/**
 * The review: every connector whose source can start a process, and each of its READ tools that
 * does so without letting the caller pick what runs. Writes are not listed: I26 refuses them all.
 * Reviewed 2026-10-05 against @nimbus-dev/connectors 0.2.1 and 0.2.2, identical for these eleven;
 * the iac, kubernetes and prepare-tool entries re-reviewed 2026-11-08 against 0.9.0; the aws and iac
 * entries re-reviewed 2026-11-27 against 0.21.0 (aws_lambda_get, the two change-set reads).
 */
const REVIEWED_PROCESS_CONNECTORS: Readonly<
  Record<string, { readonly reads: readonly string[]; readonly why: string }>
> = {
  // `aws` and `kubectl` install as native `.exe` on Windows, so no `cmd.exe` re-parses their argv;
  // the caller value rides a flag-value slot / an isSafeCliArg-guarded positional and picks a
  // RESOURCE, never the code. STATED RESIDUAL: this rests on those CLIs being native executables —
  // were one resolved to a `.cmd` wrapper, the `az`/`gcloud` reasoning below would apply to it too.
  athena: {
    reads: ["athena_get", "athena_list", "athena_search"],
    why: "fixed `aws athena` list/get calls; every caller value is an isSafeCliArg-guarded flag value (aws → native .exe)",
  },
  aws: {
    reads: [
      "aws_budget_get",
      "aws_budget_list",
      "aws_cost_allocation_tag_list",
      "aws_cost_anomaly_list",
      "aws_cost_anomaly_monitor_list",
      "aws_cost_anomaly_subscription_list",
      "aws_cost_list",
      "aws_cost_recommendation_list",
      "aws_ec2_instance_get",
      "aws_ecs_service_get",
      "aws_ecs_service_list",
      "aws_lambda_get",
      "aws_lambda_list",
    ],
    why: "fixed `aws` subcommands; the caller values (`--cluster`, `--services`, `--instance-ids`, `--function-name`) are flag values, the instance id additionally matching `^i-[0-9a-f]{8,17}$` and the function a Lambda name or function ARN (`awsCliArg`, so no `file://` or `@=` value) (aws → native .exe). Connectors 0.28.0 cost reads (`aws ce`, `aws budgets`, `aws cost-optimization-hub`): a budget name, a monitor ARN (matching the `anomalymonitor` ARN form), a page cursor and the status/type enums are flag values through `awsCliArg`; group-by keys, service names, resource types, regions and account ids go into a JSON document the connector writes to a scratch file it names itself, never into argv",
  },
  azure: {
    reads: [...AZURE_REST_READS],
    why: "its two original reads (azure_app_service_list, azure_aks_node_pool_get) ran `az`, a `.cmd` wrapper on Windows whose argv cmd.exe re-parses, until connectors 0.39.1; they call the ARM REST API since, and stay refused as code execution until the owner rules otherwise. Connectors 0.29.0 cost reads (reviewed 2026-12-21): the five ARM REST reads below send their values as an encoded URL path (`encodedPath`, each segment `encodeURIComponent`-encoded after a per-value schema) and a JSON body to management.azure.com over HTTPS; the only process the connector can start is `az account get-access-token` with a fixed argv and no caller value (`arm.ts` `defaultAzToken`), checked by the test `the azure REST reads never put a caller value into an argv`",
  },
  bigquery: {
    reads: ["bigquery_get", "bigquery_list", "bigquery_search"],
    why: "its only spawn is `gcloud auth print-access-token`, with no caller input; tools are REST (no caller value reaches any CLI argv)",
  },
  "cloud-logging": {
    reads: [],
    why: "its reads invoke `gcloud`, a `.cmd` wrapper on Windows whose argv cmd.exe re-parses; a caller value reaches it (cloud_logging_get's sinkName; isSafeCliArg permits `\"`/`&`), so all reads are refused as code execution",
  },
  cloudwatch: {
    reads: ["cloudwatch_get", "cloudwatch_list", "cloudwatch_search"],
    why: "fixed `aws logs` calls; every caller value is an isSafeCliArg-guarded flag value (aws → native .exe)",
  },
  gcp: {
    reads: [...GCP_REST_READS],
    why: "its original reads invoke `gcloud`, a `.cmd` wrapper on Windows whose argv cmd.exe re-parses; a caller value reaches it (gcp_cloud_run_service_list's projectId/region in `--flag=value`), so those are refused as code execution; the five cost reads of connectors 0.30.0 call Google's REST APIs, and the one process they can start (`gcloud config config-helper --format=json`, for a token) has an argv of literals",
  },
  iac: {
    reads: [
      "iac_cloudformation_changeset_get",
      "iac_cloudformation_changesets_list",
      "iac_cloudformation_stack_get",
    ],
    why: "every other tool hands terraform or pulumi a caller-named directory, which evaluates its code (the plan, the destroy plan, `show -json` and, as a write, the init are refused as code execution); the three CloudFormation reads are fixed `aws cloudformation describe-stacks`, `list-change-sets` and `describe-change-set` calls whose caller values (stack name, change-set name or ARN) are `awsCliArg`-guarded flag values (aws → native .exe); the change-set prepare tool is refused as a prepare tool",
  },
  kubernetes: {
    reads: ["k8s_deployment_get", "k8s_deployment_list", "k8s_event_list", "k8s_pod_list"],
    why: "fixed `kubectl get <resource>`; the caller values are the `-n` flag's value and, for `k8s_deployment_get`, one isSafeCliArg-guarded name positional (kubectl → native .exe)",
  },
  sagemaker: {
    reads: ["sagemaker_get", "sagemaker_list", "sagemaker_search"],
    why: "fixed `aws sagemaker` calls; every caller value is an isSafeCliArg-guarded flag value (aws → native .exe)",
  },
  "vertex-ai": {
    reads: [],
    why: "its reads invoke `gcloud`, a `.cmd` wrapper on Windows whose argv cmd.exe re-parses; a caller value reaches it (vertex_ai_get's modelId, the region; isSafeCliArg permits `\"`/`&`), so all reads are refused as code execution",
  },
};

/** The connectors whose reads invoke a `gcloud` `.cmd` wrapper (or did `az`) and are refused. */
const CMD_WRAPPER_CONNECTORS = ["azure", "cloud-logging", "gcp", "vertex-ai"] as const;

/** The key a session lists a connector's tools under: its directory, `-` → `_`. */
function serverKey(connector: string): string {
  return connector.replaceAll("-", "_");
}

/** How the federated invoke gate treats a tool of a process-capable connector. */
function verdict(connector: string, toolId: string): string {
  if (isConnectorCodeExecutionToolId(toolId)) return "refused: code execution";
  if (isConnectorWriteToolId(toolId)) return "refused: write";
  // A prepare tool (connectors 0.9.0) is refused by the composed federated predicate: the peer
  // never runs the step that precedes a write either. `iac_cloudformation_changeset_create` creates
  // an object in AWS (remote execution, `aws` is a native executable) and `k8s_manifest_plan` asks
  // the API server for a dry run (`kubectl` likewise): reviewed, not code execution on this machine.
  if (isConnectorWriteOrPrepareToolId(toolId)) return "refused: prepare";
  return REVIEWED_PROCESS_CONNECTORS[connector]?.reads.includes(toolId) === true
    ? "reviewed read"
    : "UNCLASSIFIED";
}

describe("I26 code-execution sync guard — the installed connectors package", () => {
  test("the scan followed every import and registration it found", () => {
    expect(SCAN.violations.map((v) => `${v.file}:${String(v.line)} ${v.reason}`)).toEqual([]);
  });

  test("every listed code-executing tool is still registered by a connector that can spawn", () => {
    // A renamed tool would leave the list naming nothing while the new name ran unrefused.
    const registered = new Set(SCAN.connectors.flatMap((c) => c.toolIds));
    expect([...CONNECTOR_CODE_EXECUTION_TOOL_IDS].filter((id) => !registered.has(id))).toEqual([]);
  });

  test("every connector that can start a process has been reviewed — and no reviewed one has stopped", () => {
    expect(
      SCAN.connectors.map((c) => c.id),
      "a connector can now start a process: review whether any of its tools lets the caller pick " +
        "what runs, and add it to REVIEWED_PROCESS_CONNECTORS (or the code-execution list)",
    ).toEqual(Object.keys(REVIEWED_PROCESS_CONNECTORS).sort((a, b) => a.localeCompare(b)));
  });

  test("every tool of such a connector is refused at the federated gate or reviewed", () => {
    const unclassified = SCAN.connectors.flatMap((c) =>
      c.toolIds.filter((t) => verdict(c.id, t) === "UNCLASSIFIED").map((t) => `${c.id}: ${t}`),
    );
    expect(
      unclassified,
      "a tool of a process-capable connector is neither refused nor reviewed — decide whether the " +
        "caller can pick what it runs (CONNECTOR_CODE_EXECUTION_TOOL_IDS) or review it as a read",
    ).toEqual([]);
  });

  test("and the same verdict holds in the `<server>_<tool>` form a federated session executes", () => {
    const drifted = SCAN.connectors.flatMap((c) =>
      c.toolIds
        .filter(
          (t) =>
            isConnectorCodeExecutionToolId(`${serverKey(c.id)}_${t}`) !==
            isConnectorCodeExecutionToolId(t),
        )
        .map((t) => `${serverKey(c.id)}_${t}`),
    );
    expect(drifted).toEqual([]);
  });

  test("each reviewed read still exists, and is neither code execution nor a write", () => {
    const stale: string[] = [];
    for (const [id, review] of Object.entries(REVIEWED_PROCESS_CONNECTORS)) {
      if (review.why.trim() === "") stale.push(`${id}: reviewed without a reason`);
      const tools = SCAN.connectors.find((c) => c.id === id)?.toolIds ?? [];
      for (const read of review.reads) {
        if (!tools.includes(read)) stale.push(`${id}: ${read} is no longer registered`);
        if (isConnectorCodeExecutionToolId(read) || isConnectorWriteToolId(read)) {
          stale.push(`${id}: ${read} is reviewed as a read but refused as well`);
        }
      }
    }
    expect(stale).toEqual([]);
  });

  test("every az/gcloud-backed connector's reads are refused, leaving none answerable to a peer", () => {
    // The Windows `.cmd` argument-injection class: `az` / `gcloud` re-parse their argv, so a caller
    // value reaching one escapes its slot. Refused at connector-read granularity — every tool these
    // connectors register is a refused write or refused code execution, never a reviewed read — so an
    // argv change inside one cannot silently reopen the vector.
    const stillAnswerable: string[] = [];
    for (const id of CMD_WRAPPER_CONNECTORS) {
      expect(REVIEWED_PROCESS_CONNECTORS[id]?.reads, id).toEqual([...(REST_READS[id] ?? [])]);
      const derived = SCAN.connectors.find((c) => c.id === id);
      expect(derived, `${id} is no longer process-capable in the census`).toBeDefined();
      for (const tool of derived?.toolIds ?? []) {
        const restRead = (REST_READS[id] ?? []).includes(tool);
        if (
          !restRead &&
          (verdict(id, tool) === "reviewed read" || verdict(id, tool) === "UNCLASSIFIED")
        ) {
          stillAnswerable.push(`${id}: ${tool} (${verdict(id, tool)})`);
        }
      }
    }
    expect(stillAnswerable).toEqual([]);
  });

  // `az` and `gcloud` are `.cmd` wrappers on Windows: a value in their argv could escape its slot.
  // A connector's REST reads are exempt from the refusal only while no code of theirs starts a
  // process with a value. The scanned modules build and send the REST calls and never import the
  // process helpers; the one process they can cause is the token request, whose argv is all literals.
  // So: every file of the connector but the token module, and gcp's original tools, which run `gcloud`.
  const REST_READ_MODULES: readonly {
    id: string;
    cliModules: readonly string[];
    tokenModule: string;
    tokenWord: string;
  }[] = [
    { id: "azure", cliModules: [], tokenModule: "arm.ts", tokenWord: '"get-access-token"' },
    {
      id: "gcp",
      cliModules: ["tools.ts"],
      tokenModule: "google-api.ts",
      tokenWord: '"config-helper"',
    },
  ];
  for (const { id, cliModules, tokenModule, tokenWord } of REST_READ_MODULES) {
    test(`the ${id} REST reads never put a caller value into an argv`, () => {
      expect(Object.keys(REST_READS)).toContain(id);
      const dir = join(installedConnectorsPackageRoot(), "connectors", id, "src");
      const read = (f: string) => stripComments(readFileSync(join(dir, f), "utf8"));
      const modules = readdirSync(dir, { recursive: true, encoding: "utf8" })
        .map((f) => f.replaceAll("\\", "/"))
        .filter((f) => f.endsWith(".ts") && f !== tokenModule && !cliModules.includes(f));
      expect(modules).toContain("cost-tools.ts");
      for (const f of modules) {
        expect(read(f), f).not.toMatch(
          /run-cli-json|runCli|azJson|gcloudJson|Bun\.spawn|child_process|spawn\(/,
        );
      }
      const token = read(tokenModule);
      expect(token.match(/runCliJsonThrowing\(/g)?.length).toBe(1); // the one token call
      const call = /return runCliJsonThrowing\(\s*\[([^\]]*)\]/.exec(token)?.[1] ?? "";
      // Every element of the argv is a string literal: nothing a caller chooses.
      expect(
        call
          .split(",")
          .map((x) => x.trim())
          .filter((x) => x !== ""),
      ).toSatisfy((xs: string[]) => xs.every((x) => /^"[A-Za-z0-9:./ =-]*"$/.test(x)));
      expect(call).toContain(tokenWord);
    });
  }

  test("no code-executing tool is read-only to share replay, the other door a caller names tools through", () => {
    // `share.replay` runs the tool ids an untrusted share file names, gated by a NAME-based read
    // classifier that dropped `preview` for exactly this reason.
    expect([...CONNECTOR_CODE_EXECUTION_TOOL_IDS].filter((id) => isReadOnlyToolId(id))).toEqual([]);
  });
});

describe("I26 code-execution sync guard — guarding the guard", () => {
  test("it derived a plausible census, each connector's tools exactly once", () => {
    // 0.2.1 and 0.2.2 both have eleven process-capable connectors registering 42 tools; an empty or
    // collapsing derivation would pass every check above forever.
    expect(SCAN.connectors.length).toBeGreaterThanOrEqual(11);
    const tools = SCAN.connectors.flatMap((c) => c.toolIds);
    expect(tools.length).toBeGreaterThanOrEqual(42);
    expect(new Set(tools).size).toBe(tools.length);
  });

  test("the iac connector is in it, and its two code-executing reads with it", () => {
    // The finding this guard exists for: if the scan stopped seeing iac, the review would be moot.
    const iac = SCAN.connectors.find((c) => c.id === "iac");
    expect(iac?.toolIds).toEqual(
      expect.arrayContaining(["iac_terraform_plan", "iac_pulumi_preview"]),
    );
  });

  test("every listed id is refused bare and namespaced, at any depth", () => {
    for (const id of CONNECTOR_CODE_EXECUTION_TOOL_IDS) {
      expect(isConnectorCodeExecutionToolId(id), id).toBe(true);
      expect(isConnectorCodeExecutionToolId(`iac_${id}`), id).toBe(true);
      expect(isConnectorCodeExecutionToolId(`team_bundle_iac_${id}`), id).toBe(true);
    }
  });
});
