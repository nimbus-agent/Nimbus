/** Names and addresses of Azure DevOps: which organization a text means, and which ticket an address names. */

export const ADO_ORIGIN = "https://dev.azure.com";

const ORG_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/;
const OLD_HOST = /^([a-z0-9-]+)\.visualstudio\.com$/;
const STARTS_WITH_HOST = /^(?:[a-z]+:\/\/|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/:]|$))/i;
const TICKET_PATH = /^\/([^/]+)\/_workitems\/edit\/(\d{1,10})\/?$/;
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
  return ORG_NAME.test(org) ? { ok: true, org } : { ok: false, reason: "invalid" };
}

/** A path part as it was written, or null when it could lead somewhere else. */
function decodedPart(raw: string): string | null {
  let part: string;
  try {
    part = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return isPlainPathPart(part) && !/[/\\]/.test(part) ? part : null;
}

/** Whether a name can stand as one encoded part of a path: `.` and `..` are resolved away even when encoded. */
export function isPlainPathPart(part: string): boolean {
  return part !== "" && part !== "." && part !== "..";
}

/** The ticket an address names, only in the stored organization: the token is sent for no other. */
export function ticketAddress(
  raw: string,
  org: string | null,
): { readonly project: string; readonly id: number } | null {
  const url = org === null ? null : parseUrl(raw);
  const cloud = url === null ? null : cloudAddress(url);
  if (cloud === null || cloud.org.toLowerCase() !== org?.toLowerCase()) return null;
  const [, rawProject = "", rawId = ""] = TICKET_PATH.exec(cloud.path) ?? [];
  const project = decodedPart(rawProject);
  const id = Number(rawId);
  return project === null || id < 1 || id > MAX_ID ? null : { project, id };
}

export function ticketUrl(org: string, project: string, id: number): string {
  return `${ADO_ORIGIN}/${org}/${encodeURIComponent(project)}/_workitems/edit/${String(id)}`;
}
