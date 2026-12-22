// The before-state readers of the mobile build and release writes: Bitrise, Codemagic, TestFlight
// and Firebase App Distribution.

import {
  arrayAt,
  type BeforeInput,
  type BeforePicked,
  beforeReplyJson,
  boolAt,
  excerptHead,
  listAt,
  nonEmptyString,
  presentFields,
  shownHead,
  stringAt,
} from "../before-select.ts";
import type { BeforeStateField, BeforeStateGuard } from "../types.ts";
import { timeAt } from "./vercel-readers.ts";

// ---------------------------------------------------------------------------------------------
// Bitrise and Codemagic
// ---------------------------------------------------------------------------------------------

/** `bitrise_build_latest` input: the app, branch and workflow the trigger will build. */
export function bitriseLatestReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const appSlug = nonEmptyString(input["appSlug"]);
  const branch = nonEmptyString(input["branch"]);
  const workflow = nonEmptyString(input["workflow"]);
  return appSlug === undefined || branch === undefined || workflow === undefined
    ? undefined
    : { appSlug, branch, workflow };
}

/** Bitrise `bitrise_build_latest` (before-state): the latest build of this branch and workflow, or none. */
export function selectBitriseLatest(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  if (!Object.hasOwn(j as object, "build")) throw new Error("before reply: no build");
  const slug = stringAt(j, ["build", "slug"]);
  if (slug === undefined) {
    return [{ label: "Latest build", value: "(none: no build of this branch and workflow yet)" }];
  }
  return [
    { label: "Latest build", value: excerptHead(slug) },
    ...presentFields([
      ["Status", shownHead(stringAt(j, ["build", "status_text"]))],
      ["Branch", shownHead(stringAt(j, ["build", "branch"]))],
      ["Workflow", shownHead(stringAt(j, ["build", "triggered_workflow"]))],
      ["Triggered", shownHead(stringAt(j, ["build", "triggered_at"]))],
      ["Finished", shownHead(stringAt(j, ["build", "finished_at"]))],
    ]),
  ];
}

/** `codemagic_build_latest` input: the app, workflow and branch the trigger will build. */
export function codemagicLatestReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const appId = nonEmptyString(input["appId"]);
  const workflowId = nonEmptyString(input["workflowId"]);
  const branch = nonEmptyString(input["branch"]);
  return appId === undefined || workflowId === undefined || branch === undefined
    ? undefined
    : { appId, workflowId, branch };
}

/**
 * Codemagic `codemagic_build_latest` (before-state): the latest build of this workflow and branch
 * among the app's last builds (the connector scans 50 and says how many), or none. Codemagic's
 * field names are the connector's, unverified against a live account.
 */
export function selectCodemagicLatest(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  if (!Object.hasOwn(j as object, "build")) throw new Error("before reply: no build");
  const id = stringAt(j, ["build", "id"]);
  if (id === undefined) {
    const scanned = stringAt(j, ["scanned"]);
    return [
      {
        label: "Latest build",
        value:
          scanned === undefined
            ? "(none found)"
            : `(none of this workflow and branch in the app's last ${scanned} builds)`,
      },
    ];
  }
  return [
    { label: "Latest build", value: excerptHead(id) },
    ...presentFields([
      ["Status", shownHead(stringAt(j, ["build", "status"]))],
      ["Branch", shownHead(stringAt(j, ["build", "branch"]))],
      ["Workflow", shownHead(stringAt(j, ["build", "workflowId"]))],
      ["Build number", shownHead(stringAt(j, ["build", "index"]))],
      ["Created", shownHead(timeAt(j, ["build", "createdAt"]))],
      ["Finished", shownHead(timeAt(j, ["build", "finishedAt"]))],
    ]),
  ];
}

// ---------------------------------------------------------------------------------------------
// TestFlight
// ---------------------------------------------------------------------------------------------

/** `testflight_beta_groups_list` input: the app's groups, at the connector's maximum of 200. */
export function testflightGroupsReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const appId = nonEmptyString(input["appId"]);
  return appId === undefined ? undefined : { appId, limit: 200 };
}

/** `testflight_build_groups_get` input: the build id. */
export function testflightBuildGroupsReadArgs(
  input: BeforeInput,
): Record<string, unknown> | undefined {
  const buildId = nonEmptyString(input["buildId"]);
  return buildId === undefined ? undefined : { buildId };
}

/** The target group ids from the input, or `undefined` when they are not a list of strings. */
function targetGroupIds(picked: BeforePicked): readonly string[] | undefined {
  const v = picked["betaGroupIds"];
  if (!Array.isArray(v)) return undefined;
  const ids: string[] = [];
  for (const e of v as unknown[]) {
    if (typeof e !== "string" || e === "") return undefined;
    ids.push(e);
  }
  return ids;
}

/** The group with `id` in a `{groups: [...]}` reply, else `undefined`. */
function groupById(reply: unknown, id: string): unknown {
  return (arrayAt(reply, ["groups"]) ?? []).find((g) => stringAt(g, ["id"]) === id);
}

/** How a group's public link reads: `on`, `off`, or `unknown` (the field is absent or not a boolean). */
function publicLink(g: unknown): "on" | "off" | "unknown" {
  const v = boolAt(g, ["publicLinkEnabled"]);
  if (v === undefined) return "unknown";
  return v ? "on" : "off";
}

/** Target groups that get a before-state line of their own. */
const TESTFLIGHT_OWN_LINES = 12;

const PUBLIC_LINK_TEXT = {
  on: "PUBLIC LINK ON (anyone with the link can join)",
  off: "public link off",
  unknown: "public link not reported",
} as const;

function groupLine(g: unknown): string {
  const name = stringAt(g, ["name"]) ?? "(no name)";
  const internal = boolAt(g, ["isInternalGroup"]);
  let kind = "kind unknown";
  if (internal !== undefined) kind = internal ? "internal" : "external";
  return `${name} (${kind}; ${PUBLIC_LINK_TEXT[publicLink(g)]})`;
}

/**
 * TestFlight (before-state) for a distribute: for EACH target group id, its name, whether it is
 * internal or external and whether its PUBLIC LINK is on (OR-D3-3: always shown), or that it is not
 * one of this app's groups; then the groups the build is already in. The preview shows the ids; the
 * names come from the app's first 200 groups.
 */
export function selectTestflightDistribute(
  reply: unknown,
  picked: BeforePicked,
  alsoReply: unknown,
): readonly BeforeStateField[] {
  const groups = beforeReplyJson(reply);
  const build = beforeReplyJson(alsoReply);
  const ids = targetGroupIds(picked);
  if (ids === undefined) throw new Error("before reply: target groups are not a list of ids");
  const lines = ids.map((id) => {
    const g = groupById(groups, id);
    return g === undefined ? "NOT a group of this app" : groupLine(g);
  });
  // Each of the first targets has its own line; the rest share one (a prompt shows at most 20
  // before-state fields). The guard checks every target either way.
  const own = lines.slice(0, TESTFLIGHT_OWN_LINES).map((value, i) => ({
    label: `Target group ${ids[i] ?? ""}`,
    value: excerptHead(value),
  }));
  const rest = lines.slice(TESTFLIGHT_OWN_LINES);
  const more =
    rest.length === 0
      ? []
      : [
          {
            label: `More target groups (${String(rest.length)})`,
            value: excerptHead(
              rest.map((value, i) => `${ids[TESTFLIGHT_OWN_LINES + i] ?? ""}: ${value}`).join("; "),
            ),
          },
        ];
  return [
    ...own,
    ...more,
    { label: "Build already in", value: listAt(build, ["groups"], "name") ?? "(not shown)" },
  ];
}

/**
 * TestFlight guard (OR-D3-3): the model door refuses a distribute to a group whose public link is
 * ON, to a group that is not one of the app's, and to a group whose link state cannot be read
 * (an internal group that reports no link state is the one exception: internal groups have none).
 * The read happens before the prompt; the window between this read and the dispatch is a stated
 * bound of D3b (closed by the connector's own dispatch check, connectors 0.11.0).
 */
export const TESTFLIGHT_PUBLIC_LINK_GUARD: BeforeStateGuard = {
  reason:
    "a target beta group has a public link on, is not one of this app's groups, or its link state cannot be read: the model cannot distribute to it",
  appliesTo: (picked) => picked["betaGroupIds"] !== undefined,
  allows: (reply, picked) => {
    const ids = targetGroupIds(picked);
    if (ids === undefined || ids.length === 0) return false;
    const groups = beforeReplyJson(reply);
    return ids.every((id) => {
      const g = groupById(groups, id);
      if (g === undefined) return false;
      const link = publicLink(g);
      if (link === "off") return true;
      return link === "unknown" && boolAt(g, ["isInternalGroup"]) === true;
    });
  },
};

// ---------------------------------------------------------------------------------------------
// Firebase App Distribution
// ---------------------------------------------------------------------------------------------

/** `firebase_get` input: the app and the release. */
export function firebaseReleaseReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const appId = nonEmptyString(input["appId"]);
  const releaseId = nonEmptyString(input["releaseId"]);
  return appId === undefined || releaseId === undefined ? undefined : { appId, releaseId };
}

/**
 * Firebase `firebase_get` (before-state) for a distribute: the release (display and build version,
 * created time, release notes, test state when Firebase reports one). Firebase cannot say who
 * already has the release, so a fixed line says every group and tester sent is sent it.
 */
export function selectFirebaseRelease(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const version = stringAt(j, ["displayVersion"]);
  const build = stringAt(j, ["buildVersion"]);
  if (version === undefined && build === undefined) {
    throw new Error("before reply: no release version");
  }
  return [
    ...presentFields([
      ["Display version", shownHead(version)],
      ["Build version", shownHead(build)],
      ["Created", shownHead(stringAt(j, ["createTime"]))],
      ["Test state", shownHead(stringAt(j, ["testState"]))],
      ["Release notes", shownHead(stringAt(j, ["releaseNotes", "text"]))],
    ]),
    {
      label: "Already sent",
      value:
        "Firebase cannot say who already has this release: every group and tester above is sent it",
    },
  ];
}
