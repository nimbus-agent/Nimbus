// The before-state reader of the Netlify build, and the guard on its production branch.

import {
  arrayAt,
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
import type { BeforeStateField, BeforeStateGuard } from "../types.ts";

// ---------------------------------------------------------------------------------------------
// Netlify
// ---------------------------------------------------------------------------------------------

/** `netlify_get` input: the site id. */
export function netlifySiteReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const siteId = nonEmptyString(input["siteId"]);
  return siteId === undefined ? undefined : { siteId };
}

/** `netlify_deploy_list` input: the site id and the last five deploys (the connector's maximum is ten). */
export function netlifyDeploysReadArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const siteId = nonEmptyString(input["siteId"]);
  return siteId === undefined ? undefined : { siteId, perPage: 5 };
}

/** The site's production branch (`build_settings.repo_branch`, which the connector's own search reads). */
function netlifyProductionBranch(site: unknown): string | undefined {
  // A real string only: `stringAt` would read a number as its digits, and a guard that compared a
  // branch against a coerced number would be comparing something Netlify never reported.
  const settings: unknown = (site as { build_settings?: unknown } | null)?.build_settings;
  const raw: unknown = (settings as { repo_branch?: unknown } | null)?.repo_branch;
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

/** A branch name without a leading `refs/heads/`, so the long form cannot slip past the comparison. */
function bareBranch(b: string): string {
  return b.startsWith("refs/heads/") ? b.slice("refs/heads/".length) : b;
}

function netlifyDeployLine(d: unknown): string | undefined {
  const state = stringAt(d, ["state"]);
  if (state === undefined) return undefined;
  const parts = [
    state,
    stringAt(d, ["context"]),
    stringAt(d, ["branch"]),
    stringAt(d, ["commit_ref"]),
    stringAt(d, ["created_at"]),
  ].filter((p): p is string => p !== undefined);
  return parts.join(" | ");
}

/**
 * Netlify (before-state) for a build: the site, its URL, its PRODUCTION BRANCH, the live deploy,
 * and the last five deploys with their context. The branch is shown beside the production branch
 * so a build that is really a production publish reads as one.
 */
export function selectNetlifyBuild(
  reply: unknown,
  picked: BeforePicked,
  alsoReply: unknown,
): readonly BeforeStateField[] {
  const site = beforeReplyJson(reply);
  const deploys = beforeReplyJson(wrapList(alsoReply));
  const name = stringAt(site, ["name"]);
  const production = netlifyProductionBranch(site);
  const branch = picked["branch"];
  let effect: string;
  if (picked["production"] === true) {
    effect = "PRODUCTION: the build is published to the live site when it succeeds";
  } else if (typeof branch === "string") {
    effect =
      production !== undefined && bareBranch(branch) === bareBranch(production)
        ? "this is the production branch: it would be published to the live site"
        : "a branch deploy: it is not published to the live site";
  } else {
    effect = "(no branch and no production flag)";
  }
  const published = stringAt(site, ["published_deploy", "id"]);
  const lines = (arrayAt(deploys, ["deploys"]) ?? [])
    .slice(0, 5)
    .map((d) => netlifyDeployLine(d))
    .filter((l): l is string => l !== undefined);
  return [
    { label: "Site", value: excerptHead(name ?? requiredStringAt(site, ["id"])) },
    ...presentFields([
      ["URL", shownHead(stringAt(site, ["ssl_url"]) ?? stringAt(site, ["url"]))],
      [
        "Production branch",
        production === undefined ? "(not shown: unreadable)" : shownHead(production),
      ],
      [
        "Live deploy",
        published === undefined
          ? undefined
          : shownHead(
              [
                published,
                stringAt(site, ["published_deploy", "state"]),
                stringAt(site, ["published_deploy", "branch"]),
                stringAt(site, ["published_deploy", "commit_ref"]),
              ]
                .filter((p): p is string => p !== undefined)
                .join(" | "),
            ),
      ],
      ["Effect", effect],
      [
        "Recent deploys",
        lines.length === 0
          ? "(none)"
          : shownHead(lines.map((l, i) => `${String(i + 1)}. ${l}`).join("; ")),
      ],
    ]),
  ];
}

/**
 * `netlify_deploy_list` replies with a bare array, which `beforeReplyJson` refuses; the
 * `also` reply is wrapped in an object here (an MCP result is unwrapped to its text first).
 */
function wrapList(reply: unknown): unknown {
  if (typeof reply === "object" && reply !== null && Object.hasOwn(reply, "content")) {
    const parsed = beforeReplyJson(reply);
    return { deploys: Array.isArray(parsed) ? parsed : [] };
  }
  return { deploys: Array.isArray(reply) ? reply : [] };
}

/**
 * Netlify guard (OR-D3-1, plan finding 8): a `branch` equal to the site's production branch is a
 * production publish WITHOUT `production: true`. The write is refused when its branch is the
 * production branch, or when the production branch cannot be read (fail closed).
 */
export const NETLIFY_PRODUCTION_BRANCH_GUARD: BeforeStateGuard = {
  reason:
    "this branch is the site's production branch, or the site's production branch cannot be read: pass production: true to publish production",
  appliesTo: (picked) => typeof picked["branch"] === "string",
  allows: (reply, picked) => {
    const branch = picked["branch"];
    if (typeof branch !== "string") return false;
    const production = netlifyProductionBranch(beforeReplyJson(reply));
    if (production === undefined) return false;
    return bareBranch(branch) !== bareBranch(production);
  },
};
