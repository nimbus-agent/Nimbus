/** Which of the document's servers an extension may call, and the network entry each needs. */

import { isIP } from "node:net";
import { validateAndNormalizePermissions } from "@nimbus-dev/registry-format";
import { own } from "../refs.ts";
import { type Context, warn } from "./context.ts";

// ---------------------------------------------------------------------------------------------
// Servers and hosts
// ---------------------------------------------------------------------------------------------

export interface UsableServer {
  /** `https://<host[:port]><base path without trailing />`. */
  readonly url: string;
  /** The `permissions.network` entry: `host`, or `host:port` when the port is not 443. */
  readonly host: string;
}

function substituteVariables(template: string, variables: unknown): string | { error: string } {
  let missing: string | undefined;
  const out = template.replaceAll(/\{([^{}]*)\}/g, (_m: string, name: string) => {
    const value = own(own(variables, name), "default");
    if (typeof value === "string") return value;
    missing ??= name;
    return "";
  });
  return missing === undefined ? out : { error: `variable {${missing}} has no default` };
}

function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
}

function isLocalHostName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local");
}

function hostRejection(url: URL): string | undefined {
  if (url.protocol !== "https:") return "not https";
  if (url.username !== "" || url.password !== "") return "carries credentials";
  if (url.search !== "" || url.hash !== "") return "has a query or fragment";
  const bare = url.hostname.replaceAll(/^\[|\]$/g, "");
  if (isIP(bare) !== 0) return "is an IP literal";
  if (isLocalHostName(url.hostname)) return "is a local host name";
  return undefined;
}

function networkEntryValid(entry: string): boolean {
  try {
    validateAndNormalizePermissions({ network: [entry] });
    return true;
  } catch {
    return false;
  }
}

function parseServerUrl(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

function evaluateServer(server: unknown, ctx: Context): UsableServer | undefined {
  const template = own(server, "url");
  if (typeof template !== "string") {
    warn(ctx, "a server has no url; skipped");
    return undefined;
  }
  const reject = (why: string): undefined => {
    warn(ctx, `server ${template}: ${why}; skipped`);
    return undefined;
  };
  const substituted = substituteVariables(template, own(server, "variables"));
  if (typeof substituted !== "string") return reject(substituted.error);
  const url = parseServerUrl(substituted);
  if (url === undefined) return reject("not an absolute URL");
  const why = hostRejection(url);
  if (why !== undefined) return reject(why);
  const host = url.port === "" ? url.hostname : `${url.hostname}:${url.port}`;
  if (!networkEntryValid(host)) return reject(`host ${host} is not a valid hostname`);
  ctx.sawUsableServer = true;
  return { url: `https://${url.host}${trimTrailingSlashes(url.pathname)}`, host };
}

/** Every server in `list` evaluated (so each bad one is warned about); the first usable one. */
export function firstUsableServer(list: unknown, ctx: Context): UsableServer | undefined {
  if (!Array.isArray(list)) return undefined;
  let first: UsableServer | undefined;
  for (const server of list) {
    const usable = evaluateServer(server, ctx);
    first ??= usable;
  }
  return first;
}

export function hasServers(list: unknown): boolean {
  return Array.isArray(list) && list.length > 0;
}
