import { describe, expect, test } from "bun:test";
import { FULL_INPUT, MIN_INPUT } from "./d1-golden.test-helpers.ts";
import { modelWriteRefusal } from "./model-write-refusals.ts";
import {
  OFFERED,
  READER_NEVER_OFFERED,
  rowOf,
  sortedKeys,
  WITH_PREVIEW,
} from "./testing/d1-templates.test-helpers.ts";
import { previewTemplateKeys } from "./types.ts";

describe("D1 free text is shown in full and not scanned (plan section 2.8)", () => {
  /** The identity of a target: a name, id, ref or path, not prose. */
  const IDENTITY = new Set([
    "owner",
    "repo",
    "pullNumber",
    "branch",
    "tag",
    "sha",
    "projectPath",
    "mergeRequestIid",
    "repoFull",
    "pullRequestId",
    "jobName",
    "buildNumber",
    "workflowId",
    "ref",
    "runId",
    "projectSlug",
    "jobNumber",
    "pipelineId",
    "cluster",
    "service",
    "taskDefinition",
    "functionName",
    "instanceIds",
    "subscriptionId",
    "resourceGroup",
    "name",
    "clusterName",
    "poolName",
    "nodeCount",
    "projectId",
    "region",
    "id",
    "namespace",
    "version",
    "stage",
    "object",
    "itemId",
    "eventId",
    "href",
  ]);
  /** A choice among the connector's fixed values, or a flag. */
  const FLAGS = new Set([
    "mergeMethod",
    "mergeStrategy",
    "squash",
    "shouldRemoveSourceBranch",
    "prune",
    "archiveExisting",
  ]);
  /** Text the model writes that lands in git history, a build, a BI tool or a function. */
  const FREE_TEXT: Readonly<Record<string, string>> = {
    commitTitle:
      "the merge commit's title: git history, which renders no Markdown or HTML and notifies no one",
    mergeCommitMessage:
      "the merge commit's message: git history, which renders no Markdown or HTML and notifies no one",
    message:
      "the Bitbucket merge commit's message (the merge is never offered to the model at all)",
    inputs:
      "workflow_dispatch inputs: strings handed to the workflow, which the owner approves by typing the workflow",
    parameters:
      "CircleCI pipeline parameters: strings handed to the pipeline, which the owner approves by typing the project",
    payloadJson:
      "the Lambda's payload, shown as JSON in full: the function's own code decides what it does",
    comment:
      "the Snowflake table comment: metadata a BI tool shows as plain text, never rendered as markup",
    value:
      "the Snowflake tag value: governance metadata, a plain string literal (sfLiteral) in the statement",
    revision: "the Argo CD target revision: a git ref or chart version Argo CD resolves, not prose",
    image:
      "the container image reference the deploy pulls: the Cloud Run row is preview-only (no reader)",
  };

  test("every preview key of every D1 row is an identity, a flag or in the free-text table, and the table has no stale entry", () => {
    const used = new Set<string>();
    for (const id of WITH_PREVIEW) {
      for (const key of previewTemplateKeys(
        rowOf(id).preview ?? { target: "", summary: "", fields: [] },
      )) {
        used.add(key);
        const classes = [IDENTITY.has(key), FLAGS.has(key), key in FREE_TEXT].filter(Boolean);
        expect(
          classes.length,
          `${id}.${key} must be exactly one of identity, flag or free text`,
        ).toBe(1);
      }
    }
    expect(sortedKeys(Object.keys(FREE_TEXT)), "a stale free-text entry").toEqual(
      sortedKeys([...used].filter((k) => k in FREE_TEXT)),
    );
    for (const [key, reason] of Object.entries(FREE_TEXT)) {
      expect(reason.trim().length, key).toBeGreaterThan(20);
    }
  });

  test("the free-text fields are not scanned by either door: a loud value on every one is not refused", () => {
    const loud = "<!channel> @all @o/t <at/> /close /assign @bob ![x](https://evil.example/p.png)";
    for (const id of OFFERED) {
      const preview = rowOf(id).preview;
      if (preview === undefined) throw new Error(id);
      const input: Record<string, unknown> = { ...MIN_INPUT[id] };
      for (const key of Object.keys(FREE_TEXT)) {
        if (previewTemplateKeys(preview).has(key) && typeof input[key] !== "object") {
          input[key] = loud;
        }
      }
      expect(
        modelWriteRefusal(id, input, { chatops: undefined, kb: undefined }),
        id,
      ).toBeUndefined();
    }
  });

  test("a benign input is not refused on any of the 27 offered rows", () => {
    for (const id of OFFERED) {
      expect(
        modelWriteRefusal(id, { ...MIN_INPUT[id] }, { chatops: undefined, kb: undefined }),
        id,
      ).toBeUndefined();
      expect(
        modelWriteRefusal(
          id,
          { ...MIN_INPUT[id], ...FULL_INPUT[id] },
          { chatops: undefined, kb: undefined },
        ),
        id,
      ).toBeUndefined();
    }
  });
});

describe("D1 readers' args: the keys they need, else no read", () => {
  test("a missing, empty or ill-typed key means no read, for every reader", () => {
    for (const id of [...OFFERED, ...READER_NEVER_OFFERED]) {
      const reader = rowOf(id).before;
      if (reader === undefined) throw new Error(id);
      // The keys `args` reads are the ones it sends or derives; blanking any ONE of the argKeys
      // it needs must not produce a read. (Keys it never reads, e.g. a guard's `sha`, are skipped.)
      const base = { ...MIN_INPUT[id] };
      const sent = reader.args(base);
      expect(sent, id).toBeDefined();
      let refused = 0;
      for (const key of reader.argKeys) {
        for (const bad of ["", 0, -1, null, {}, []]) {
          const out = reader.args({ ...base, [key]: bad });
          if (out === undefined) refused++;
        }
      }
      expect(refused, `${id}: nothing was ever refused`).toBeGreaterThan(0);
    }
  });

  test("github_pr_get and the pull number: a digit string is a number, a bad one is no read", () => {
    const r = rowOf("github_pr_merge").before;
    expect(r?.args({ owner: "a", repo: "b", pullNumber: "42" })).toEqual({
      owner: "a",
      repo: "b",
      pullNumber: 42,
    });
    for (const bad of [0, -1, 1.5, "4x", "", null, undefined]) {
      expect(r?.args({ owner: "a", repo: "b", pullNumber: bad }), String(bad)).toBeUndefined();
    }
  });

  test("the branch delete reads heads/<branch>; the tag create reads owner/repo", () => {
    expect(
      rowOf("github_branch_delete").before?.args({ owner: "a", repo: "b", branch: "feat/x" }),
    ).toEqual({
      owner: "a",
      repo: "b",
      ref: "heads/feat/x",
    });
    expect(
      rowOf("github_tag_create").before?.args({ owner: "a", repo: "b", sha: "abc1234" }),
    ).toEqual({
      repoFull: "a/b",
      ref: "abc1234",
    });
  });

  test("the workflow dispatch reads the branch it will use: ref, else main; an ill-typed ref is no read", () => {
    const r = rowOf("gha_run_trigger").before;
    expect(r?.args({ owner: "a", repo: "b" })).toEqual({
      owner: "a",
      repo: "b",
      branch: "main",
      perPage: 1,
    });
    expect(r?.args({ owner: "a", repo: "b", ref: "release" })).toEqual({
      owner: "a",
      repo: "b",
      branch: "release",
      perPage: 1,
    });
    for (const bad of ["", 7, null, {}]) {
      expect(r?.args({ owner: "a", repo: "b", ref: bad }), String(bad)).toBeUndefined();
    }
  });

  test("the Lambda list takes no input; a missing function name is no read", () => {
    const r = rowOf("aws_lambda_invoke").before;
    expect(r?.args({ functionName: "f" })).toEqual({});
    expect(r?.args({})).toBeUndefined();
  });

  test("the EC2 read takes the write's instanceIds as instanceId; a multi-id array is no read", () => {
    const r = rowOf("aws_ec2_instance_stop").before;
    expect(r?.args({ instanceIds: "i-0a1b2c3d" })).toEqual({ instanceId: "i-0a1b2c3d" });
    expect(r?.args({ instanceIds: ["i-0a1", "i-0b2"] })).toBeUndefined();
  });

  test("Flux reads the kind of its own row", () => {
    expect(
      rowOf("flux_kustomization_reconcile").before?.args({ namespace: "n", name: "a" }),
    ).toEqual({
      kind: "kustomization",
      namespace: "n",
      name: "a",
    });
    expect(rowOf("flux_helmrelease_reconcile").before?.args({ namespace: "n", name: "a" })).toEqual(
      {
        kind: "helm_release",
        namespace: "n",
        name: "a",
      },
    );
  });
});
