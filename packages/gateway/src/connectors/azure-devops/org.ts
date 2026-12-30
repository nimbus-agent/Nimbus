/** Names and addresses of Azure DevOps: which organization, ticket, pull request, build or repository an address names. */

import { AZURE_ORG_NAME, azureGitPath, decodedPathPart } from "../../util/azure-repo-name.ts";

export const ADO_ORIGIN = "https://dev.azure.com";

const OLD_HOST = /^([a-z0-9-]+)\.visualstudio\.com$/;
const STARTS_WITH_HOST = /^(?:[a-z]+:\/\/|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/:]|$))/i;
const TICKET_PATH = /^\/([^/]+)\/_workitems\/edit\/(\d{1,10})\/?$/;
const PULL_REQUEST = /^\/pullrequest\/(\d{1,10})\/?$/;
const BUILD_PATH = /^\/([^/]+)\/_build\/results\/?$/;
const GITHUB_REPO = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/;
const MAX_ID = 2_147_483_647;

/** `server`: an address, but not Microsoft's cloud (Azure DevOps Server is not supported). */
export type ParsedOrg =
  | { readonly ok: true; readonly org: string }
  | { readonly ok: false; readonly reason: "server" | "invalid" };

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** The organization of a cloud address and the path behind it; null for any other address. */
function cloudAddress(url: URL): { readonly org: string; readonly path: string } | null {
  if (url.protocol !== "https:" || url.port !== "") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.host === "dev.azure.com") {
    const [, org = "", ...rest] = url.pathname.split("/");
    return { org, path: `/${rest.join("/")}` };
  }
  const org = OLD_HOST.exec(url.host)?.[1];
  return org === undefined ? null : { org, path: url.pathname };
}

export function parseOrg(raw: string): ParsedOrg {
  const text = raw.trim();
  let org = text;
  if (STARTS_WITH_HOST.test(text)) {
    const url = parseUrl(text.includes("://") ? text : `https://${text}`);
    const cloud = url === null ? null : cloudAddress(url);
    if (cloud === null) return { ok: false, reason: "server" };
    org = cloud.org;
  }
  return AZURE_ORG_NAME.test(org) ? { ok: true, org } : { ok: false, reason: "invalid" };
}

/** Whether a name can stand as one encoded part of a path: `.` and `..` are resolved away even when encoded. */
export function isPlainPathPart(part: string): boolean {
  return part !== "" && part !== "." && part !== "..";
}

/** The path behind the stored organization, or null for an address elsewhere: the token is sent for no other. */
function pathIn(raw: string, org: string | null): string | null {
  const url = org === null ? null : parseUrl(raw);
  const cloud = url === null ? null : cloudAddress(url);
  return cloud === null || cloud.org.toLowerCase() !== org?.toLowerCase() ? null : cloud.path;
}

/** The ticket an address names, only in the stored organization. */
export function ticketAddress(
  raw: string,
  org: string | null,
): { readonly project: string; readonly id: number } | null {
  const [, rawProject = "", rawId = ""] = TICKET_PATH.exec(pathIn(raw, org) ?? "") ?? [];
  const project = decodedPathPart(rawProject);
  const id = Number(rawId);
  return project === null || id < 1 || id > MAX_ID ? null : { project, id };
}

export function ticketUrl(org: string, project: string, id: number): string {
  return `${ADO_ORIGIN}/${org}/${encodeURIComponent(project)}/_workitems/edit/${String(id)}`;
}

export type PullRequestAddress = {
  readonly project: string;
  readonly repo: string;
  readonly id: number;
};

/** The pull request an address names, only in the stored organization. */
export function pullRequestAddress(raw: string, org: string | null): PullRequestAddress | null {
  const at = azureGitPath(pathIn(raw, org) ?? "");
  const id = Number(PULL_REQUEST.exec(at?.rest ?? "")?.[1] ?? 0);
  return at === null || id < 1 || id > MAX_ID ? null : { project: at.project, repo: at.repo, id };
}

export function pullRequestUrl(org: string, project: string, repo: string, id: number): string {
  const path = [org, project, "_git", repo, "pullrequest", String(id)].map(encodeURIComponent);
  return `${ADO_ORIGIN}/${path.join("/")}`;
}

export type BuildAddress = { readonly project: string; readonly id: number };

/** The build an address names, only in the stored organization. */
export function buildAddress(raw: string, org: string | null): BuildAddress | null {
  const project = decodedPathPart(BUILD_PATH.exec(pathIn(raw, org) ?? "")?.[1] ?? "");
  const text = parseUrl(raw)?.searchParams.get("buildId") ?? "";
  const id = /^\d{1,10}$/.test(text) ? Number(text) : 0;
  return project === null || id < 1 || id > MAX_ID ? null : { project, id };
}

export function buildUrl(org: string, project: string, id: number): string {
  return `${ADO_ORIGIN}/${org}/${encodeURIComponent(project)}/_build/results?buildId=${String(id)}`;
}

/** `<owner>/<name>` of an address on github.com, as it is written there. */
export function githubRepoIn(raw: string): string | null {
  const url = parseUrl(raw);
  if (url?.origin !== "https://github.com") return null;
  const [, owner, name] = GITHUB_REPO.exec(url.pathname) ?? [];
  return owner === undefined || name === undefined ? null : `${owner}/${name}`;
}

/** The repository an address of Azure Repos names. A clone address may carry a user name; no request is made with it. */
export function azureCodeIn(
  raw: string,
  org: string,
): { readonly project: string; readonly repo: string } | null {
  const url = parseUrl(raw);
  if (url === null) return null;
  url.username = "";
  url.password = "";
  const at = azureGitPath(pathIn(url.href, org) ?? "");
  return at === null || at.rest !== "" ? null : { project: at.project, repo: at.repo };
}
