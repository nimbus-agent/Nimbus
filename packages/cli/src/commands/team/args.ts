/** The argv grammar of `nimbus team`: one parser per subcommand, each with its own usage line. */

import { isIPv6 } from "node:net";

import type { TeamCommand } from "./types.ts";

function collectFilters(args: string[]): Array<{ kind: string; value: string }> {
  const filters: Array<{ kind: string; value: string }> = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--type" || a === "--service" || a === "--tag") {
      const v = args[i + 1];
      if (typeof v !== "string" || v.length === 0) throw new Error(`${a} requires a value`);
      filters.push({ kind: a.slice(2), value: v });
      i += 1;
    }
  }
  return filters;
}

const PAIR_USAGE = "Usage: nimbus team pair <host>[:<port>] <code>";

/** `gw.lan`, `gw.lan:7700`, `::1` or `[::1]:7700`. Without a port the gateway uses its default. */
function parseHostPort(address: string): { host: string; port?: number } {
  if (isIPv6(address)) return { host: address };
  const m = /^(?:\[([^\]]+)\]|([^:]+))(?::(\d{1,5}))?$/.exec(address);
  if (m === null) throw new Error(`Not a host or host:port: ${address}\n${PAIR_USAGE}`);
  const host = m[1] ?? m[2] ?? "";
  if (m[3] === undefined) return { host };
  const port = Number(m[3]);
  if (port < 1 || port > 65_535) throw new Error(`Port must be 1 to 65535: ${address}`);
  return { host, port };
}

function parsePair(rest: string[]): TeamCommand {
  const [address, code] = rest;
  if (!address || !code) throw new Error(PAIR_USAGE);
  return { kind: "pair", ...parseHostPort(address), code };
}

function parseNamespace(rest: string[]): TeamCommand {
  const action = rest[0];
  if (action === "publish") {
    const name = rest[1];
    if (!name) throw new Error("Usage: nimbus team namespace publish <name> --type T --service S");
    const filters = collectFilters(rest.slice(2));
    if (filters.length === 0)
      throw new Error("publish requires at least one --type/--service/--tag");
    return { kind: "namespacePublish", name, filters };
  }
  if (action === "grant") {
    const [namespace, peerId, role] = [rest[1], rest[2], rest[3]];
    if (!namespace || !peerId || !role)
      throw new Error(
        "Usage: nimbus team namespace grant <ns> <peerId> <viewer|editor|owner> [--standing]",
      );
    return {
      kind: "namespaceGrant",
      namespace,
      peerId,
      role,
      standing: rest.includes("--standing"),
    };
  }
  if (action === "revoke") {
    const [namespace, peerId] = [rest[1], rest[2]];
    if (!namespace || !peerId) throw new Error("Usage: nimbus team namespace revoke <ns> <peerId>");
    return { kind: "namespaceRevoke", namespace, peerId };
  }
  throw new Error("Usage: nimbus team namespace [publish|grant|revoke] ...");
}

function parseQuery(rest: string[]): TeamCommand {
  const [namespace, peerId, ...purposeParts] = rest;
  if (!namespace || !peerId || purposeParts.length === 0) {
    throw new Error('Usage: nimbus team query <ns> <peerId> "<purpose>"');
  }
  return { kind: "query", namespace, peerId, purpose: purposeParts.join(" ") };
}

function parseWhoKnows(rest: string[]): TeamCommand {
  const [peerId, ...queryParts] = rest;
  const q = queryParts.join(" ");
  if (!peerId || q.length === 0) throw new Error('Usage: nimbus team who-knows <peerId> "<query>"');
  return { kind: "whoKnows", peerId, query: q };
}

function parseConsent(rest: string[]): TeamCommand {
  const requestId = rest[0];
  const verb = rest[1];
  if (requestId === undefined || (verb !== "approve" && verb !== "deny")) {
    throw new Error("usage: nimbus team consent <requestId> approve|deny");
  }
  return { kind: "consent", requestId, approved: verb === "approve" };
}

function parseRespond(verb: "approve" | "deny", rest: string[]): TeamCommand {
  const requestId = rest[0];
  if (!requestId) throw new Error(`Usage: nimbus team ${verb} <requestId>`);
  if (rest.includes("--as") && flagValue(rest, "--as") !== "self") {
    throw new Error(
      "Your answer counts only in your own name, so --as cannot name somebody else. Nimbus has no way yet for colleagues to vote from their own computers.",
    );
  }
  return { kind: "respond", requestId, approved: verb === "approve" };
}

function parseSecrets(args: string[]): Record<string, string> {
  const secrets: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--secret") {
      const kv = args[i + 1];
      const eq = typeof kv === "string" ? kv.indexOf("=") : -1;
      if (typeof kv !== "string" || eq <= 0) throw new Error("--secret requires key=value");
      secrets[kv.slice(0, eq)] = kv.slice(eq + 1);
      i += 1;
    }
  }
  return secrets;
}

function parseVault(rest: string[]): TeamCommand {
  const action = rest[0];
  if (action === "put") {
    const [entry, service] = [rest[1], rest[2]];
    if (!entry || !service)
      throw new Error("Usage: nimbus team vault put <entry> <service> --secret key=value");
    const secrets = parseSecrets(rest.slice(3));
    if (Object.keys(secrets).length === 0)
      throw new Error("vault put requires at least one --secret key=value");
    return { kind: "vaultPut", entry, service, secrets };
  }
  if (action === "grant" || action === "revoke") {
    const [entry, peerId, toolId] = [rest[1], rest[2], rest[3]];
    if (!entry || !peerId || !toolId)
      throw new Error(`Usage: nimbus team vault ${action} <entry> <peerId> <toolId>`);
    return action === "grant"
      ? { kind: "vaultGrant", entry, peerId, toolId }
      : { kind: "vaultRevoke", entry, peerId, toolId };
  }
  if (action === "list") return { kind: "vaultList" };
  throw new Error("Usage: nimbus team vault [put|grant|revoke|list] ...");
}

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function parseInvoke(rest: string[]): TeamCommand {
  const [peerId, entry, toolId] = [rest[0], rest[1], rest[2]];
  if (!peerId || !entry || !toolId)
    throw new Error(
      'Usage: nimbus team invoke <peerId> <entry> <toolId> --purpose "<why>" [--args <json>]',
    );
  const purpose = flagValue(rest, "--purpose") ?? "";
  const argsRaw = flagValue(rest, "--args");
  let args: unknown = {};
  if (argsRaw !== undefined) {
    try {
      args = JSON.parse(argsRaw);
    } catch {
      throw new Error("--args must be valid JSON");
    }
  }
  return { kind: "invoke", peerId, entry, toolId, purpose, args };
}

function parseDelegate(rest: string[]): TeamCommand {
  const delegatePeer = rest[0];
  const scope = flagValue(rest, "--scope");
  const expiresRaw = flagValue(rest, "--expires");
  const colon = typeof scope === "string" ? scope.indexOf(":") : -1;
  if (!delegatePeer || typeof scope !== "string" || colon <= 0 || expiresRaw === undefined) {
    throw new Error("Usage: nimbus team delegate <peerId> --scope kind:value --expires <seconds>");
  }
  const expires = Number.parseInt(expiresRaw, 10);
  if (!Number.isFinite(expires) || expires <= 0)
    throw new Error("--expires must be a positive number of seconds");
  return {
    kind: "delegate",
    delegatePeer,
    scopeKind: scope.slice(0, colon),
    scopeValue: scope.slice(colon + 1),
    expires,
  };
}

function parseAudit(rest: string[]): TeamCommand {
  const namespace = rest[0];
  if (!namespace || namespace.startsWith("--")) {
    throw new Error('Usage: nimbus team audit <namespace> [--purpose "<why>"] [--since <unixMs>]');
  }
  const purpose = flagValue(rest, "--purpose") ?? "team-audit";
  const sinceRaw = flagValue(rest, "--since");
  let sinceMs = 0;
  if (sinceRaw !== undefined) {
    sinceMs = Number.parseInt(sinceRaw, 10);
    if (!Number.isFinite(sinceMs) || sinceMs < 0)
      throw new Error("--since must be a non-negative unix-ms timestamp");
  }
  return { kind: "audit", namespace, purpose, sinceMs };
}

function parsePurge(rest: string[]): TeamCommand {
  const externalId = flagValue(rest, "--user");
  if (typeof externalId !== "string" || externalId.length === 0) {
    throw new Error("Usage: nimbus team purge --user <externalId> [--yes]");
  }
  return { kind: "purge", externalId, yes: rest.includes("--yes") || rest.includes("--force") };
}

export function parseTeamArgs(argv: string[]): TeamCommand {
  const [sub, ...rest] = argv;
  switch (sub) {
    case undefined:
    case "discover":
      return { kind: "discover" };
    case "pair":
      return parsePair(rest);
    case "namespace":
      return parseNamespace(rest);
    case "query":
      return parseQuery(rest);
    case "who-knows":
      return parseWhoKnows(rest);
    case "consent":
      return parseConsent(rest);
    case "listen":
      return { kind: "listen" };
    case "vault":
      return parseVault(rest);
    case "invoke":
      return parseInvoke(rest);
    case "delegate":
      return parseDelegate(rest);
    case "delegations":
      return { kind: "delegations" };
    case "audit":
      return parseAudit(rest);
    case "purge":
      return parsePurge(rest);
    case "approve":
    case "deny":
      return parseRespond(sub, rest);
    default:
      throw new Error(
        `Unknown subcommand: ${sub}\nUsage: nimbus team [discover|pair|namespace|query|who-knows|vault|invoke|delegate|delegations|approve|deny|audit|purge|schedule|listen|revoke-peer]`,
      );
  }
}
