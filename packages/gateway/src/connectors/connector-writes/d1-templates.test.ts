// Phase 9.7 D1: the typed previews, before-readers and guards of the Wave 4 rows the model is
// offered (merges, deletes, CI runs, AWS, GitOps, ML, warehouse). Each row's template keys are its
// tool's input-schema keys in the installed `@nimbus-dev/connectors` (the D-X PR1 release), checked
// twice: a spelled-out constant AND the installed source. The reply fixtures follow the shape each
// connector's writer or projection produces (GitHub, GitLab, Bitbucket, Jenkins, GitHub Actions,
// CircleCI, Argo CD, Flux, MLflow and Graph return the service's JSON as is; the GitHub commit,
// the CircleCI job, the EC2 instance, the ECS service and the Snowflake object are the
// connector's own projections).
import { describe, expect, test } from "bun:test";

import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import { isReadOnlyToolId } from "../../share/read-tool-registry.ts";
import { isConnectorWriteToolId } from "../connector-write-registry.ts";
import {
  declaredInputKeys,
  followedConstStatement,
  matchingClose,
  withSchemaArgumentDeclarations,
} from "../testing/connector-schema-source.ts";
import {
  installedConnectorsPackageRoot,
  readConnectorPackageSources,
  scanWriteToolRegistrations,
} from "../testing/connector-write-registrations.ts";
import { renderConfirmText } from "./confirm.ts";
import { GOLDEN_FULL, GOLDEN_MIN } from "./d1-golden.test-helpers.ts";
import { FULL_INPUT, MIN_INPUT } from "./d1-inputs.test-helpers.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { isModelOfferableRow, MODEL_NEVER_OFFERED_TOOL_IDS } from "./model-offerable.ts";
import {
  linesOf,
  OFFERED,
  PREVIEW_ONLY,
  READER_NEVER_OFFERED,
  rowOf,
  sortedKeys,
  WITH_PREVIEW,
} from "./testing/d1-templates.test-helpers.ts";
import { previewTemplateKeys } from "./types.ts";

/** The two multi-file commit writes (D1c): bound, previewed with a diff and offered; tested in commit-bound.test.ts. */
const COMMITS = ["github_file_commit", "gitlab_commit_create"] as const;
type D1Row = (typeof WITH_PREVIEW)[number];

/** The input keys the installed source declares for each write (sorted). */
const DECLARED_KEYS: Readonly<Record<D1Row, readonly string[]>> = {
  github_pr_merge: ["commitTitle", "mergeMethod", "owner", "pullNumber", "repo", "sha"],
  github_branch_delete: ["branch", "owner", "repo"],
  github_tag_create: ["owner", "repo", "sha", "tag"],
  gitlab_mr_merge: [
    "mergeCommitMessage",
    "mergeRequestIid",
    "projectPath",
    "sha",
    "shouldRemoveSourceBranch",
    "squash",
  ],
  bitbucket_pr_merge: ["mergeStrategy", "message", "pullRequestId", "repoFull"],
  jenkins_build_trigger: ["jobName"],
  jenkins_build_abort: ["buildNumber", "jobName"],
  gha_run_trigger: ["inputs", "owner", "ref", "repo", "workflowId"],
  gha_run_cancel: ["owner", "repo", "runId"],
  circleci_pipeline_trigger: ["branch", "parameters", "projectSlug", "tag"],
  circleci_job_cancel: ["jobNumber", "projectSlug"],
  gitlab_pipeline_retry: ["pipelineId", "projectPath"],
  gitlab_pipeline_cancel: ["pipelineId", "projectPath"],
  aws_ecs_service_update: ["cluster", "service", "taskDefinition"],
  aws_lambda_invoke: ["functionName", "payloadJson"],
  aws_ec2_instance_stop: ["instanceIds"],
  aws_ec2_instance_start: ["instanceIds"],
  azure_app_service_restart: ["name", "resourceGroup", "subscriptionId"],
  azure_aks_node_pool_scale: [
    "clusterName",
    "nodeCount",
    "poolName",
    "resourceGroup",
    "subscriptionId",
  ],
  gcp_cloud_run_deploy: ["image", "projectId", "region", "service"],
  argocd_app_sync: ["name", "prune", "revision"],
  argocd_app_rollback: ["id", "name"],
  flux_kustomization_reconcile: ["name", "namespace"],
  flux_helmrelease_reconcile: ["name", "namespace"],
  mlflow_model_promote: ["archiveExisting", "name", "version"],
  mlflow_model_transition_stage: ["archiveExisting", "name", "stage", "version"],
  snowflake_tag_set: ["object", "tag", "value"],
  snowflake_comment_set: ["comment", "object"],
  onedrive_item_delete: ["itemId"],
  outlook_calendar_delete: ["eventId"],
  apple_calendar_event_delete: ["href"],
};

/** The reader of each row with one: the read tool, the keys `args` sends, the extra keys declared. */
const READERS: Readonly<
  Record<
    (typeof OFFERED)[number] | (typeof READER_NEVER_OFFERED)[number],
    { readonly tool: string; readonly sent: readonly string[]; readonly extra: readonly string[] }
  >
> = {
  github_pr_merge: {
    tool: "github_pr_get",
    sent: ["owner", "pullNumber", "repo"],
    extra: ["sha"],
  },
  github_branch_delete: {
    tool: "github_ref_get",
    sent: ["owner", "ref", "repo"],
    extra: ["branch"],
  },
  github_tag_create: {
    tool: "github_commit_get",
    sent: ["ref", "repoFull"],
    extra: ["owner", "repo", "sha"],
  },
  gitlab_mr_merge: {
    tool: "gitlab_mr_get",
    sent: ["mergeRequestIid", "projectPath"],
    extra: ["sha"],
  },
  bitbucket_pr_merge: { tool: "bitbucket_pr_get", sent: ["pullRequestId", "repoFull"], extra: [] },
  jenkins_build_trigger: { tool: "jenkins_job_get", sent: ["jobName"], extra: [] },
  jenkins_build_abort: { tool: "jenkins_build_get", sent: ["buildNumber", "jobName"], extra: [] },
  gha_run_trigger: {
    tool: "gha_run_list",
    sent: ["branch", "owner", "perPage", "repo"],
    extra: ["ref"],
  },
  gha_run_cancel: { tool: "gha_run_get", sent: ["owner", "repo", "runId"], extra: [] },
  circleci_pipeline_trigger: {
    tool: "circleci_pipeline_list",
    sent: ["projectSlug"],
    extra: ["branch", "tag"],
  },
  circleci_job_cancel: {
    tool: "circleci_job_get",
    sent: ["jobNumber", "projectSlug"],
    extra: [],
  },
  gitlab_pipeline_retry: {
    tool: "gitlab_pipeline_get",
    sent: ["pipelineId", "projectPath"],
    extra: [],
  },
  gitlab_pipeline_cancel: {
    tool: "gitlab_pipeline_get",
    sent: ["pipelineId", "projectPath"],
    extra: [],
  },
  aws_ecs_service_update: {
    tool: "aws_ecs_service_get",
    sent: ["cluster", "service"],
    extra: ["taskDefinition"],
  },
  aws_lambda_invoke: { tool: "aws_lambda_list", sent: [], extra: ["functionName"] },
  aws_ec2_instance_stop: {
    tool: "aws_ec2_instance_get",
    sent: ["instanceId"],
    extra: ["instanceIds"],
  },
  aws_ec2_instance_start: {
    tool: "aws_ec2_instance_get",
    sent: ["instanceId"],
    extra: ["instanceIds"],
  },
  argocd_app_sync: { tool: "argocd_get", sent: ["name"], extra: [] },
  argocd_app_rollback: { tool: "argocd_get", sent: ["name"], extra: ["id"] },
  flux_kustomization_reconcile: {
    tool: "flux_get",
    sent: ["kind", "name", "namespace"],
    extra: [],
  },
  flux_helmrelease_reconcile: {
    tool: "flux_get",
    sent: ["kind", "name", "namespace"],
    extra: [],
  },
  mlflow_model_promote: {
    tool: "mlflow_get",
    sent: ["name"],
    extra: ["archiveExisting", "version"],
  },
  mlflow_model_transition_stage: {
    tool: "mlflow_get",
    sent: ["name"],
    extra: ["archiveExisting", "stage", "version"],
  },
  snowflake_tag_set: { tool: "snowflake_object_metadata_get", sent: ["object"], extra: ["tag"] },
  snowflake_comment_set: { tool: "snowflake_object_metadata_get", sent: ["object"], extra: [] },
  onedrive_item_delete: { tool: "onedrive_item_get", sent: ["itemId"], extra: [] },
  outlook_calendar_delete: { tool: "outlook_calendar_get", sent: ["eventId"], extra: [] },
  apple_calendar_event_delete: { tool: "apple_calendar_event_get", sent: ["href"], extra: [] },
};

const sources = readConnectorPackageSources(installedConnectorsPackageRoot());
const scan = scanWriteToolRegistrations(sources);
const codeByFile = new Map(sources.map((s) => [s.rel, stripComments(s.text)]));

/** The file a tool is registered in, and the declared keys of its schema. */
function writeRegistration(toolId: string): { file: string; keys: string[] } {
  if (toolId.startsWith("gitlab_pipeline_")) {
    // Registered through a forwarding function; the input is `gitlabPipelineGetSchema`.
    return { file: "connectors/gitlab/src/tools.ts", keys: ["pipelineId", "projectPath"] };
  }
  const reg = scan.registrations.find((r) => r.id === toolId);
  if (reg === undefined)
    throw new Error(`${toolId}: not a registered write in the installed package`);
  const code = codeByFile.get(reg.file) ?? "";
  const call = code.slice(reg.span[0], reg.span[1] + 1);
  return {
    file: reg.file,
    keys: declaredInputKeys(withSchemaArgumentDeclarations(sources, code, call, reg.file)),
  };
}

/**
 * The call that registers the READ tool `toolId` in `code`: `registerX("<id>", ...)`, from its `(`
 * to the matching `)`. A registration guarded by Outlook's `outlookToolShouldRegister("<id>", ...)`
 * is not the registration itself, so that callee is skipped.
 */
function registrationCall(code: string, toolId: string): string | undefined {
  for (const m of code.matchAll(new RegExp(`(\\w+)\\(\\s*"${toolId}"\\s*,`, "g"))) {
    if (m[1] === "outlookToolShouldRegister") continue;
    const open = m.index + (m[1]?.length ?? 0);
    const close = matchingClose(code, open);
    if (close >= 0) return code.slice(open, close + 1);
  }
  return undefined;
}

function readRegistration(toolId: string): { file: string; keys: string[] } {
  const hits = sources.flatMap((s) => {
    const code = codeByFile.get(s.rel) ?? "";
    const call = registrationCall(code, toolId);
    return call === undefined ? [] : [{ rel: s.rel, code, call }];
  });
  if (hits.length !== 1) throw new Error(`${toolId}: registered in ${String(hits.length)} files`);
  const [hit] = hits;
  if (hit === undefined) throw new Error(toolId);
  // The iCloud read passes `deleteArgs.shape`: the object it spreads is declared beside it.
  const shapeOf = /(\w+)\.shape/.exec(hit.call)?.[1];
  const shapeDecl =
    shapeOf === undefined
      ? ""
      : (followedConstStatement(sources, hit.code, hit.rel, shapeOf) ?? "");
  return {
    file: hit.rel,
    keys: declaredInputKeys(
      `${withSchemaArgumentDeclarations(sources, hit.code, hit.call, hit.rel)}
${shapeDecl}`,
    ),
  };
}

const connectorDir = (file: string): string => file.split("/").slice(0, 2).join("/");

describe("D1 rows: shape and offerability", () => {
  test("the sets are disjoint and every id is a real Wave 4 row", () => {
    const all = [...OFFERED, ...READER_NEVER_OFFERED, ...PREVIEW_ONLY, ...COMMITS];
    expect(new Set(all).size).toBe(all.length);
    expect(OFFERED).toHaveLength(27);
    for (const id of all) {
      const r = rowOf(id);
      expect(r.wave, id).toBe(4);
      expect(r.transport === "mesh" || r.transport === "write", id).toBe(true);
      expect(isConnectorWriteToolId(id), id).toBe(true);
      expect(r.confirm, id).toBeDefined();
    }
  });

  test("exactly the 27 are offered through a before-state; the Bitbucket merge and the three preview-only rows are not", () => {
    for (const id of OFFERED) {
      const r = rowOf(id);
      expect(r.preview, id).toBeDefined();
      expect(r.before, id).toBeDefined();
      expect(isModelOfferableRow(r), id).toBe(true);
    }
    for (const id of [...READER_NEVER_OFFERED, ...PREVIEW_ONLY]) {
      expect(isModelOfferableRow(rowOf(id)), id).toBe(false);
    }
    expect(rowOf("bitbucket_pr_merge").before).toBeDefined();
    expect(MODEL_NEVER_OFFERED_TOOL_IDS.has("bitbucket_pr_merge")).toBe(true);
    for (const id of PREVIEW_ONLY) {
      expect(rowOf(id).preview, id).toBeDefined();
      expect(rowOf(id).before, id).toBeUndefined();
      // OR-97-1: never offered even if a reader is added later.
      expect(MODEL_NEVER_OFFERED_TOOL_IDS.has(id), id).toBe(true);
    }
    // The commits are offered through a bound prepare step instead (D1c), not a before-state.
    for (const id of COMMITS) {
      expect(rowOf(id).before, id).toBeUndefined();
      expect(rowOf(id).bound, id).toBeDefined();
      expect(isModelOfferableRow(rowOf(id)), id).toBe(true);
    }
  });

  test("the four Kubernetes and GKE rows, the Pulumi apply and the two D2 classified-only rows are untouched: confirm only (the three plan-bound iac rows are D2's)", () => {
    for (const id of [
      "k8s_pod_delete",
      "gcp_gke_workload_restart",
      "iac_pulumi_up",
      "iac_cloudformation_changeset_discard",
    ]) {
      const r = rowOf(id);
      expect(r.preview, id).toBeUndefined();
      expect(r.before, id).toBeUndefined();
      expect(r.confirm, id).toBeDefined();
      expect(isModelOfferableRow(r), id).toBe(false);
    }
  });

  test("the template keys equal the installed schema keys, and the spelled-out keys equal the source", () => {
    for (const id of WITH_PREVIEW) {
      const preview = rowOf(id).preview;
      if (preview === undefined) throw new Error(id);
      const declared = writeRegistration(id).keys;
      expect(declared.length, `${id}: the schema shape was not recognised`).toBeGreaterThan(0);
      expect(sortedKeys(declared), id).toEqual([...DECLARED_KEYS[id]]);
      expect(sortedKeys(previewTemplateKeys(preview)), id).toEqual([...DECLARED_KEYS[id]]);
    }
  });

  test("every reader tool is a registered read of the SAME connector as its write, and a read the dispatcher accepts", () => {
    for (const id of [...OFFERED, ...READER_NEVER_OFFERED]) {
      const reader = rowOf(id).before;
      if (reader === undefined) throw new Error(id);
      expect(reader.tool, id).toBe(READERS[id].tool);
      expect(isReadOnlyToolId(reader.tool), id).toBe(true);
      expect(isConnectorWriteToolId(reader.tool), id).toBe(false);
      const read = readRegistration(reader.tool);
      expect(connectorDir(read.file), id).toBe(connectorDir(writeRegistration(id).file));
    }
  });

  test("what args sends is a subset of the keys the read tool declares and equals the spelled-out set; argKeys adds the keys the select reads", () => {
    for (const id of [...OFFERED, ...READER_NEVER_OFFERED]) {
      const want = READERS[id];
      const reader = rowOf(id).before;
      if (reader === undefined) throw new Error(id);
      const declared = new Set(readRegistration(reader.tool).keys);
      const sent = reader.args(MIN_INPUT[id] ?? {});
      expect(sent, `${id}: args refused the minimal input`).toBeDefined();
      const sentKeys = sortedKeys(Object.keys(sent ?? {}));
      expect(sentKeys, id).toEqual([...want.sent]);
      for (const k of sentKeys) expect(declared.has(k), `${id}: ${k}`).toBe(true);
      // every argKey is a write key the preview names
      const named = previewTemplateKeys(
        rowOf(id).preview ?? { target: "", summary: "", fields: [] },
      );
      for (const k of reader.argKeys) expect(named.has(k), `${id}: ${k}`).toBe(true);
      // the extra keys are exactly the argKeys the read does not need under that name
      const extra = reader.argKeys.filter((k) => !want.sent.includes(k));
      expect(sortedKeys(extra), id).toEqual([...want.extra]);
    }
  });
});

describe("D1 previews: golden lines, and every unset default says what the connector really does", () => {
  for (const id of WITH_PREVIEW) {
    test(`golden lines (required keys only): ${id}`, () => {
      expect(linesOf(id, MIN_INPUT[id] ?? {})).toEqual([...(GOLDEN_MIN[id] ?? [])]);
    });
  }

  for (const [id, input] of Object.entries(FULL_INPUT)) {
    test(`golden lines (every optional key set): ${id}`, () => {
      expect(linesOf(id, { ...input })).toEqual([...(GOLDEN_FULL[id] ?? [])]);
    });
  }

  test("every whenUnset text shows for the minimal input and is gone when the key is set", () => {
    let checked = 0;
    for (const id of WITH_PREVIEW) {
      const fields = rowOf(id).preview?.fields ?? [];
      for (const f of fields) {
        if (f.whenUnset === undefined) continue;
        const min = linesOf(id, MIN_INPUT[id] ?? {}).join("\n");
        expect(min, `${id}.${f.key}`).toContain(f.whenUnset);
        const full = FULL_INPUT[id];
        if (full === undefined || full[f.key] === undefined) {
          throw new Error(`${id}.${f.key}: no fully-set input to prove the default disappears`);
        }
        expect(linesOf(id, { ...full }).join("\n"), `${id}.${f.key}`).not.toContain(f.whenUnset);
        checked++;
      }
    }
    // github merge 3 + gitlab merge 4 + bitbucket 2 + gha 2 + circleci 3 + lambda 1 + argocd 2
    // + mlflow 2 + snowflake 1 = 20.
    expect(checked).toBe(20);
  });

  test("the unset-default texts state the connector's real default, from the installed writers", () => {
    const text = (id: string) => linesOf(id, MIN_INPUT[id] ?? {}).join("\n");
    // gha_run_trigger sends `ref ?? "main"`; circleci sends `tag` if set, else `branch ?? "main"`.
    expect(text("gha_run_trigger")).toContain("Branch or tag: (not set: main)");
    expect(text("circleci_pipeline_trigger")).toContain(
      "Branch: (not set: main, unless a tag is given)",
    );
    // aws_lambda_invoke sends no payload at all when `payloadJson` is unset.
    expect(text("aws_lambda_invoke")).toContain("(not set: no payload)");
    // mlflow: promote does `archiveExisting ?? true`, the transition `?? false`.
    expect(text("mlflow_model_promote")).toContain("defaults to true");
    expect(text("mlflow_model_transition_stage")).toContain("defaults to false");
    // Merges: an unpinned head says NOT PINNED on both services that can pin.
    expect(text("github_pr_merge")).toContain("NOT PINNED");
    expect(text("gitlab_mr_merge")).toContain("NOT PINNED");
    // Snowflake: no value is an UNSET TAG.
    expect(text("snowflake_tag_set")).toContain("the tag is REMOVED");
  });

  test("a merge or delete summary says Nimbus cannot undo it", () => {
    for (const id of [
      "github_pr_merge",
      "gitlab_mr_merge",
      "bitbucket_pr_merge",
      "outlook_calendar_delete",
      "apple_calendar_event_delete",
      "onedrive_item_delete",
    ]) {
      expect(linesOf(id, MIN_INPUT[id] ?? {}).join("\n"), id).toMatch(/cannot undo/);
    }
  });

  test("the golden table covers exactly the rows with a preview", () => {
    expect(sortedKeys(Object.keys(GOLDEN_MIN))).toEqual(sortedKeys(WITH_PREVIEW));
    expect(sortedKeys(Object.keys(MIN_INPUT))).toEqual(sortedKeys(WITH_PREVIEW));
  });
});

describe("D1 confirm text", () => {
  test("every offered row renders a confirm text from its minimal input", () => {
    for (const id of [...OFFERED, ...READER_NEVER_OFFERED, ...PREVIEW_ONLY]) {
      const out = renderConfirmText(rowOf(id), MIN_INPUT[id] ?? {});
      expect(out.ok, id).toBe(true);
    }
  });

  test("an Outlook event id ending in base64 padding is typeable and shown in the preview (an = is a value character)", () => {
    const id = "AAMkAGI2THVSAAA=";
    const out = renderConfirmText(rowOf("outlook_calendar_delete"), { eventId: id });
    expect(out).toEqual({ ok: true, text: "outlook/delete THVSAAA=" });
    const lines = linesOf("outlook_calendar_delete", { eventId: id }).join("\n");
    expect(lines).toContain(id);
  });

  test("no confirm template has an = in its literal text (the character is for values only)", () => {
    for (const r of CONNECTOR_WRITE_ROWS) {
      if (r.confirm === undefined) continue;
      expect(r.confirm.template, r.toolId).not.toContain("=");
      if (r.confirm.whenUnset !== undefined) {
        expect(r.confirm.whenUnset.template, r.toolId).not.toContain("=");
      }
    }
  });

  test("the Cloud Run deploy names its image by the last 8 characters", () => {
    const out = renderConfirmText(rowOf("gcp_cloud_run_deploy"), {
      projectId: "p1",
      region: "us-east1",
      service: "api",
      image: "gcr.io/p1/api@sha256:00000000deadbeef",
    });
    expect(out).toEqual({ ok: true, text: "gcp/deploy p1/us-east1/api deadbeef" });
  });

  test("a slashed branch is typeable, and one holding its following separator is refused", () => {
    const r = rowOf("github_branch_delete");
    expect(renderConfirmText(r, { owner: "acme", repo: "api", branch: "feat/x" })).toEqual({
      ok: true,
      text: "github/delete acme/api@feat/x",
    });
    expect(renderConfirmText(r, { owner: "acme", repo: "a@pi", branch: "x" }).ok).toBe(false);
  });
});
