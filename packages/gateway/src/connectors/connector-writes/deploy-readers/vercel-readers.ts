// The before-state readers of the Vercel redeploy and promote.

import {
  type BeforeInput,
  type BeforePicked,
  beforeReplyJson,
  excerptHead,
  nonEmptyString,
  presentFields,
  requiredStringAt,
  shownHead,
  stringAt,
} from "../before-select.ts";
import type { BeforeStateField } from "../types.ts";

/** An epoch in milliseconds as an ISO time; a string as is; anything else `undefined`. */
export function timeAt(v: unknown, path: readonly string[]): string | undefined {
  const s = stringAt(v, path);
  if (s === undefined) return undefined;
  if (/^\d{12,14}$/.test(s)) {
    // At most 14 digits is far below the Date range limit, so the time is always valid.
    return new Date(Number(s)).toISOString();
  }
  return s;
}

// ---------------------------------------------------------------------------------------------
// Vercel
// ---------------------------------------------------------------------------------------------

/** The commit message Vercel records in a deployment's `meta`, whichever Git host made it. */
function vercelCommitMessage(j: unknown): string | undefined {
  for (const key of [
    "githubCommitMessage",
    "gitlabCommitMessage",
    "bitbucketCommitMessage",
    "commitMessage",
  ]) {
    const m = stringAt(j, ["meta", key]);
    if (m !== undefined) return m;
  }
  return undefined;
}

/** A Vercel deployment as the owner needs to recognise it (documented shape of `vercel_get`). */
function vercelDeploymentFields(j: unknown, prefix: string): readonly BeforeStateField[] {
  const id = stringAt(j, ["id"]) ?? stringAt(j, ["uid"]);
  const target = stringAt(j, ["target"]);
  return presentFields([
    [`${prefix}deployment`, shownHead(id)],
    [`${prefix}project`, shownHead(stringAt(j, ["name"]))],
    [`${prefix}target`, target === undefined ? "preview" : shownHead(target)],
    [`${prefix}state`, shownHead(stringAt(j, ["readyState"]) ?? stringAt(j, ["state"]))],
    [`${prefix}URL`, shownHead(stringAt(j, ["url"]))],
    [`${prefix}created`, shownHead(timeAt(j, ["createdAt"]))],
    [`${prefix}commit message`, shownHead(vercelCommitMessage(j))],
  ]);
}

/** `vercel_get` input for a redeploy: the source deployment id. */
export function vercelRedeployReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const idOrUrl = nonEmptyString(input["deploymentId"]);
  return idOrUrl === undefined ? undefined : { idOrUrl };
}

/**
 * Vercel `vercel_get` (before-state) for a redeploy: the SOURCE deployment (its project, target,
 * state, URL, time and commit message) beside the target the new build is asked for. The deployment
 * a production redeploy replaces is not shown: the request names no project, so no read can say
 * which one is live (a stated limit, said on the prompt).
 */
export function selectVercelRedeploy(
  reply: unknown,
  picked: BeforePicked,
): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const asked = picked["target"];
  const sourceTarget = stringAt(j, ["target"]) ?? "preview";
  let effect: string;
  if (asked === "production") {
    effect =
      "a PRODUCTION build: it replaces the live site once ready; the deployment it replaces is not shown (the request names no project)";
  } else if (asked === "preview") {
    effect = "a preview build: it does not replace the live site";
  } else {
    effect = "(unknown target)";
  }
  return [
    ...vercelDeploymentFields(j, "Source "),
    ...presentFields([
      [
        "Asked",
        typeof asked === "string"
          ? `${excerptHead(sourceTarget)} -> ${excerptHead(asked)}`
          : undefined,
      ],
      ["Effect", effect],
    ]),
  ];
}

/** `vercel_project_production_get` input for a promote: the project id. */
export function vercelPromoteReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const projectId = nonEmptyString(input["projectId"]);
  return projectId === undefined ? undefined : { projectId };
}

/** `vercel_get` input for a promote: the deployment that would become production. */
export function vercelPromoteDeploymentReadArgs(
  input: BeforeInput,
): Record<string, unknown> | undefined {
  const idOrUrl = nonEmptyString(input["deploymentId"]);
  return idOrUrl === undefined ? undefined : { idOrUrl };
}

/**
 * Vercel promote (before-state): the project's CURRENT production deployment (the connector's
 * projection `{projectId, name, production: {id, url, readyState, createdAt} | null}`) and the
 * deployment that will become production (`vercel_get`). A promotion of the deployment that is
 * production already, and a deployment that belongs to another project, say so.
 */
export function selectVercelPromote(
  reply: unknown,
  picked: BeforePicked,
  alsoReply: unknown,
): readonly BeforeStateField[] {
  const project = beforeReplyJson(reply);
  const next = beforeReplyJson(alsoReply);
  const production = stringAt(project, ["production", "id"]);
  const wanted = picked["deploymentId"];
  const nextProject = stringAt(next, ["projectId"]);
  const asked = picked["projectId"];
  let note: string | undefined;
  if (production !== undefined && typeof wanted === "string" && production === wanted) {
    note = "this deployment is production already";
  } else if (nextProject !== undefined && typeof asked === "string" && nextProject !== asked) {
    note = "this deployment belongs to a different project than the one named";
  }
  const current =
    production === undefined
      ? presentFields([["Current production", "(none)"]])
      : presentFields([
          ["Current production", shownHead(production)],
          ["Current production URL", shownHead(stringAt(project, ["production", "url"]))],
          ["Current production state", shownHead(stringAt(project, ["production", "readyState"]))],
          ["Current production since", shownHead(timeAt(project, ["production", "createdAt"]))],
        ]);
  return [
    { label: "Project", value: excerptHead(requiredStringAt(project, ["projectId"])) },
    ...presentFields([["Project name", shownHead(stringAt(project, ["name"]))]]),
    ...current,
    ...vercelDeploymentFields(next, "Will become production: "),
    ...presentFields([["Note", note]]),
  ];
}
