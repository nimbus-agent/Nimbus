// `nimbus services list|show` (Phase 8 S1d-1): the service view (declared nimbus.toml services, the
// catalog-info.yaml Components in their repos, CODEOWNERS owners), read-only over the gateway's
// `services.*` IPC. Every owner is printed with the source it came from, and a declared service whose
// repo files are not fetched yet reads as "not fetched", never as unowned.

import { CliExit } from "../lib/cli-exit.ts";
import { stripControlChars } from "../lib/strip-control-chars.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliPlatformPaths } from "../paths.ts";

export const SERVICES_USAGE =
  "Usage: nimbus services list [--owned-by <team>] [--declared] [--source nimbus.toml|backstage|catalog-info|CODEOWNERS] [--limit N] [--json]\n" +
  "       nimbus services show <id> [--json]";

const SOURCES = ["nimbus.toml", "backstage", "catalog-info", "CODEOWNERS"] as const;
type Source = (typeof SOURCES)[number];

export type ServicesArgs =
  | {
      readonly kind: "list";
      readonly ownedBy?: string;
      readonly declared: boolean;
      readonly source?: Source;
      readonly limit?: number;
      readonly json: boolean;
    }
  | { readonly kind: "show"; readonly id: string; readonly json: boolean };

export interface ServicesIpc {
  call(method: string, params?: unknown): Promise<unknown>;
}
export interface ServicesSink {
  out(s: string): void;
  err(s: string): void;
}

type Sourced = { value: string; source: string };
type ServiceView = {
  id: string;
  declared: boolean;
  sources: string[];
  repos: string[];
  owners: Sourced[];
  system: Sourced | null;
  lifecycle: Sourced | null;
  catalogRef?: string | null;
  codeowners: string;
  notes: string[];
};
type ListResult = { services: ServiceView[]; matched: number; notFetched: number };

const clean = (s: string): string => stripControlChars(s);

type ListFlags = { ownedBy?: string; declared: boolean; source?: Source; limit?: number };

/** Applies one `list` flag at `argv[i]`; returns the index of the last argv it consumed, or -1. */
function takeListFlag(argv: readonly string[], i: number, acc: ListFlags): number {
  const a = argv[i] as string;
  if (a === "--declared") {
    acc.declared = true;
    return i;
  }
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) return -1;
  if (a === "--owned-by") acc.ownedBy = v;
  else if (a === "--source") {
    const s = SOURCES.find((x) => x === v);
    if (s === undefined) return -1;
    acc.source = s;
  } else if (a === "--limit") {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 1000) return -1;
    acc.limit = n;
  } else return -1;
  return i + 1;
}

export function parseServicesArgs(argv: readonly string[]): ServicesArgs | undefined {
  const [sub, ...rest] = argv;
  const json = rest.includes("--json");
  const args = rest.filter((a) => a !== "--json");
  if (sub === "show") {
    const [id, ...extra] = args;
    if (id === undefined || id.startsWith("--") || extra.length > 0) return undefined;
    return { kind: "show", id, json };
  }
  if (sub !== "list") return undefined;
  const acc: ListFlags = { declared: false };
  let i = 0;
  while (i < args.length) {
    const last = takeListFlag(args, i, acc);
    if (last < 0) return undefined;
    i = last + 1;
  }
  return { kind: "list", ...acc, json };
}

const NO_OWNER_REASON: Readonly<Record<string, string>> = {
  "not fetched": "CODEOWNERS not fetched",
  "fetch failed": "repo files could not be fetched",
  "unsupported provider": "CODEOWNERS is read only from GitHub and GitLab",
};

function ownerCell(v: ServiceView): string {
  const first = v.owners[0];
  if (first === undefined) return `— (${NO_OWNER_REASON[v.codeowners] ?? "none"})`;
  const more = v.owners.length > 1 ? ` +${String(v.owners.length - 1)}` : "";
  return `${first.value} (${first.source})${more}`;
}

function renderList(r: ListResult, sink: ServicesSink): void {
  if (r.services.length === 0) {
    sink.out(
      "No services match. Services come from [ci.service.<id>] / [metrics.dora.<id>] in nimbus.toml and catalog-info.yaml in their repos.\n",
    );
  } else {
    sink.out("SERVICE\tOWNER (SOURCE)\tREPOS\tSOURCES\n");
    for (const v of r.services) {
      sink.out(
        `${[v.id, ownerCell(v), String(v.repos.length), v.sources.join(", ")].map(clean).join("\t")}\n`,
      );
    }
    if (r.matched > r.services.length) {
      sink.out(
        `showing ${String(r.services.length)} of ${String(r.matched)}; use --limit for more\n`,
      );
    }
  }
  if (r.notFetched > 0) {
    sink.out(
      `${String(r.notFetched)} declared service's repo files are not fetched yet (they are fetched on the next GitHub or GitLab sync)\n`,
    );
  }
}

function renderShow(v: ServiceView, sink: ServicesSink): void {
  const lines = [
    `service: ${v.id} (${v.declared ? "declared" : "catalog-info only"})`,
    `sources: ${v.sources.join(", ")}`,
  ];
  if (v.owners.length === 0) {
    const why = NO_OWNER_REASON[v.codeowners];
    lines.push(why === undefined ? "owner: none" : `owner: none (${why})`);
  }
  for (const o of v.owners) lines.push(`owner: ${o.value} (${o.source})`);
  if (v.system !== null) lines.push(`system: ${v.system.value} (${v.system.source})`);
  if (v.lifecycle !== null) lines.push(`lifecycle: ${v.lifecycle.value} (${v.lifecycle.source})`);
  if (v.catalogRef != null) lines.push(`catalog_ref: ${v.catalogRef}`);
  for (const r of v.repos) lines.push(`repo: ${r}`);
  lines.push(`codeowners: ${v.codeowners}`);
  for (const n of v.notes) lines.push(`note: ${n}`);
  sink.out(`${lines.map(clean).join("\n")}\n`);
}

function listParams(a: Extract<ServicesArgs, { kind: "list" }>): Record<string, unknown> {
  return {
    ...(a.ownedBy === undefined ? {} : { ownedBy: a.ownedBy }),
    ...(a.declared ? { declared: true } : {}),
    ...(a.source === undefined ? {} : { source: a.source }),
    ...(a.limit === undefined ? {} : { limit: a.limit }),
  };
}

export async function runServicesWith(
  c: ServicesIpc,
  a: ServicesArgs,
  sink: ServicesSink,
): Promise<number> {
  try {
    if (a.kind === "list") {
      const r = (await c.call("services.list", listParams(a))) as ListResult;
      if (a.json) sink.out(`${JSON.stringify(r)}\n`);
      else renderList(r, sink);
      return 0;
    }
    const r = (await c.call("services.show", { id: a.id })) as { service: ServiceView | null };
    if (r.service === null) {
      sink.err(`nimbus services show: no service "${clean(a.id)}"\n`);
      return 1;
    }
    if (a.json) sink.out(`${JSON.stringify(r)}\n`);
    else renderShow(r.service, sink);
    return 0;
  } catch (e) {
    sink.err(`nimbus services: ${clean(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
}

export async function runServicesCommand(argv: string[]): Promise<void> {
  const a = parseServicesArgs(argv);
  if (a === undefined) {
    process.stderr.write(`${SERVICES_USAGE}\n`);
    throw new CliExit(1);
  }
  const code = await withGatewayIpc(
    (c) =>
      runServicesWith(c, a, {
        out: (s) => process.stdout.write(s),
        err: (s) => process.stderr.write(s),
      }),
    getCliPlatformPaths(),
  );
  if (code !== 0) throw new CliExit(code);
}
