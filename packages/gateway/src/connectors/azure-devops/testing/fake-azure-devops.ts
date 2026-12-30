/** A small Azure DevOps organization that answers as the real one does, for the sync's tests. */

import type { Database } from "bun:sqlite";
import { openMigratedMemoryDb } from "../../../index/migrated-db-template.ts";
import type { SyncContext } from "../../../sync/types.ts";
import { createStubVault, syncTestContext } from "../../connector-sync-test-helpers.ts";
import type { AdoFetch } from "../request.ts";
import { FakeBuilds } from "./fake-builds.ts";

export const DAY = 86_400_000;
export const NOW = Date.parse("2026-12-30T12:00:00Z");
export const ME = "guid-me";

export type FakeTicket = {
  readonly id: number;
  readonly project: string;
  readonly fields: Record<string, unknown>;
  readonly deleted?: "field" | "row";
  readonly at: number;
};

export type AdoCall = {
  readonly method: string;
  /** The path behind the organization, decoded. */
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown> | null;
  readonly redirect: string | undefined;
};

const STATES = [
  { name: "New", category: "Proposed" },
  { name: "Active", category: "InProgress" },
  { name: "Won't fix", category: "Removed" },
  { name: "Closed", category: "Completed" },
];

/** The change stream never names a ticket's parent, however it is asked. */
function withoutParent(fields: Record<string, unknown>): Record<string, unknown> {
  const { "System.Parent": _parent, ...rest } = fields;
  return rest;
}

export function signInPage(): Response {
  return new Response("<html>Object moved</html>", {
    status: 302,
    headers: { location: "https://spsprodcus4.vssps.visualstudio.com/_signin" },
  });
}

export class FakeAzureDevops {
  readonly calls: AdoCall[] = [];
  /** Every change in the order it was made; the place in it is the stream's continuation token. */
  readonly changes: FakeTicket[] = [];
  /** The pull requests as the single question answers them, by number. */
  readonly pulls = new Map<number, Record<string, unknown>>();
  readonly ci = new FakeBuilds(NOW);
  pageSize = 100;
  projectsPerPage = 100;
  /** Set, every question about pull requests is answered with this status. */
  codeStatus: number | undefined;
  /** Answers instead of the organization, when it returns something. */
  intercept: ((call: AdoCall) => Response | undefined) | undefined;

  constructor(public projects: { id: string; name: string }[]) {}

  /** A ticket was made or changed. */
  put(
    id: number,
    project: string,
    fields: Record<string, unknown> = {},
    more: Partial<FakeTicket> = {},
  ): void {
    const at = more.at ?? NOW - DAY;
    const name = this.projects.find((p) => p.id === project)?.name ?? "";
    this.changes.push({
      id,
      project,
      at,
      ...more,
      fields: {
        "System.TeamProject": name,
        "System.WorkItemType": "Bug",
        "System.Title": `Ticket ${String(id)}`,
        "System.State": "Active",
        "System.ChangedDate": new Date(at).toISOString(),
        ...fields,
      },
    });
  }

  /** A pull request of the project's repository `<project id>-api`, active and a day old when nothing else is said. */
  pull(id: number, project: string, change: Record<string, unknown> = {}): void {
    const { name = "" } = this.projects.find((p) => p.id === project) ?? {};
    this.pulls.set(id, {
      pullRequestId: id,
      status: "active",
      creationDate: new Date(NOW - DAY).toISOString(),
      title: `Pull request ${String(id)}`,
      description: "",
      sourceRefName: `refs/heads/work-${String(id)}`,
      targetRefName: "refs/heads/main",
      mergeStatus: "succeeded",
      isDraft: false,
      lastMergeSourceCommit: { commitId: String(id).padStart(40, "0") },
      reviewers: [],
      ...this.pulls.get(id),
      ...change,
      repository: { id: `${project}-api`, name: "API", project: { id: project, name } },
    });
  }

  /** The requests whose path ends so. */
  asked(ending: string): AdoCall[] {
    return this.calls.filter((c) => c.path.endsWith(ending));
  }

  /** The numbers of the pull requests that were asked for one by one. */
  askedSingly(): number[] {
    return this.calls.flatMap((c) => {
      const id = /\/pullrequests\/(\d+)$/.exec(c.path)?.[1];
      return id === undefined ? [] : [Number(id)];
    });
  }

  readonly fetch: AdoFetch = async (address, init) => {
    const url = new URL(address);
    const [, org, ...rest] = url.pathname.split("/").map(decodeURIComponent);
    if (url.origin !== "https://dev.azure.com" || org !== "acme")
      throw new Error("another address");
    const call: AdoCall = {
      method: init.method ?? "GET",
      path: rest.join("/"),
      query: Object.fromEntries(url.searchParams),
      body:
        init.body === undefined ? null : (JSON.parse(String(init.body)) as Record<string, unknown>),
      redirect: init.redirect,
    };
    this.calls.push(call);
    return this.intercept?.(call) ?? this.answer(call);
  };

  private answer(call: AdoCall): Response {
    const [project = "", , , resource] = call.path.split("/");
    if (call.path === "_apis/projects") return this.listProjects(call);
    if (call.path.startsWith("_apis/projects/")) {
      const wanted = call.path.split("/")[2]?.toLowerCase() ?? "";
      const found = this.projects.find((p) => [p.id, p.name.toLowerCase()].includes(wanted));
      return found === undefined ? Response.json({}, { status: 404 }) : Response.json(found);
    }
    switch (resource) {
      case "pullrequests":
        if (this.codeStatus !== undefined) return Response.json({}, { status: this.codeStatus });
        return this.pullRequests(project, call);
      case "repositories":
        if (this.codeStatus !== undefined) return Response.json({}, { status: this.codeStatus });
        return this.onePull(project, call);
      case "builds":
        return this.ci.answer(project, call);
      case "workitemtypes":
        return Response.json({
          value: ["Bug", "Epic", "Test Case"].map((name) => ({ name, states: STATES })),
        });
      case "workitemtypecategories":
        return Response.json({
          value: [
            { referenceName: "Microsoft.HiddenCategory", workItemTypes: [{ name: "Test Case" }] },
          ],
        });
      case "reporting":
        return this.revisions(project, call);
      case "wiql":
        return this.mine(project, call);
      case "workitemsbatch":
        return this.batch(call);
      default:
        return Response.json({}, { status: 404 });
    }
  }

  private listProjects({ query }: AdoCall): Response {
    const from = Number(query["continuationToken"] ?? 0);
    const upTo = from + this.projectsPerPage;
    const headers: Record<string, string> =
      upTo < this.projects.length ? { "x-ms-continuationtoken": String(upTo) } : {};
    return Response.json({ value: this.projects.slice(from, upTo) }, { headers });
  }

  private pullRequests(project: string, call: AdoCall): Response {
    return /\/\d+$/.test(call.path) ? this.onePull(project, call) : this.listPulls(project, call);
  }

  /** A list shortens the text and leaves the joined tickets out. */
  private listPulls(project: string, { query }: AdoCall): Response {
    const [status, sort, from, to] = [
      query["searchCriteria.status"],
      query["searchCriteria.queryTimeRangeType"],
      Date.parse(query["searchCriteria.minTime"] ?? ""),
      Date.parse(query["searchCriteria.maxTime"] ?? ""),
    ];
    if (status !== "active" && (sort !== "closed" || Number.isNaN(from + to)))
      return Response.json({}, { status: 400 });
    const found = [...this.pulls.values()].filter((pull) => {
      const { id } = (pull["repository"] as { project: { id: string } }).project;
      const at = Date.parse(String(pull["closedDate"]));
      const inTime = status === "active" || (at >= from && at <= to);
      return id === project && pull["status"] === status && inTime;
    });
    found.sort((a, b) => Number(b["pullRequestId"]) - Number(a["pullRequestId"]));
    const skip = Number(query["$skip"] ?? 0);
    return Response.json({
      value: found
        .slice(skip, skip + Number(query["$top"]))
        .map(({ workItemRefs: _left, ...pull }) => ({
          ...pull,
          description: String(pull["description"]).slice(0, 400),
        })),
    });
  }

  private onePull(project: string, { path, query }: AdoCall): Response {
    const pull = this.pulls.get(Number(path.split("/").at(-1)));
    const {
      id,
      name,
      project: owner,
    } = (pull?.["repository"] ?? { project: {} }) as {
      id?: string;
      name?: string;
      project: { id?: string; name?: string };
    };
    const repository = /\/repositories\/([^/]+)\//.exec(path)?.[1] ?? id;
    const named = (part: string, ...names: (string | undefined)[]): boolean =>
      names.some((n) => n?.toLowerCase() === part.toLowerCase());
    if (
      pull === undefined ||
      !named(project, owner.id, owner.name) ||
      !named(repository ?? "", id, name)
    )
      return Response.json({ message: "TF401180" }, { status: 404 });
    const { workItemRefs, ...plain } = pull;
    return Response.json(
      query["includeWorkItemRefs"] === "true" ? { ...plain, workItemRefs } : plain,
    );
  }

  private revisions(project: string, { query }: AdoCall): Response {
    const token = query["continuationToken"];
    const start = query["startDateTime"];
    if ((token === undefined) === (start === undefined)) return Response.json({}, { status: 400 });
    const from = token === undefined ? 0 : Number(token.split(";")[1]);
    const latest = new Map<number, number>();
    for (const [i, c] of this.changes.entries()) latest.set(c.id, i);
    const all = this.changes.flatMap((c, i) =>
      c.project === project &&
      i >= from &&
      latest.get(c.id) === i &&
      (start === undefined || c.at >= Date.parse(start))
        ? [{ c, i }]
        : [],
    );
    const page = all.slice(0, this.pageSize);
    const last = page.length === all.length;
    const next = last ? this.changes.length : (page.at(-1)?.i ?? 0) + 1;
    return Response.json({
      values: page.map(({ c }) => ({
        id: c.id,
        rev: 1,
        fields: {
          ...withoutParent(c.fields),
          ...(c.deleted === "field" ? { "System.IsDeleted": true } : {}),
        },
        ...(c.deleted === "row" ? { isDeleted: true } : {}),
      })),
      nextLink: "https://evil.example/not-followed",
      continuationToken: `${project};${String(next)}`,
      isLastBatch: last,
    });
  }

  /** The newest state of each ticket that was not deleted. */
  private current(): FakeTicket[] {
    const byId = new Map(this.changes.map((c) => [c.id, c]));
    return [...byId.values()].filter((c) => c.deleted === undefined);
  }

  private mine(project: string, { body, query }: AdoCall): Response {
    const text = String(body?.["query"]);
    if (!text.includes("@project") || !text.includes("@Me"))
      return Response.json({}, { status: 400 });
    const found = this.current().filter((c) => {
      const assignee = c.fields["System.AssignedTo"] as { id?: string } | undefined;
      const state = String(c.fields["System.State"]).replaceAll("'", "''");
      return c.project === project && assignee?.id === ME && !text.includes(`'${state}'`);
    });
    return Response.json({
      workItems: found.slice(0, Number(query["$top"])).map((c) => ({ id: c.id, url: "x" })),
    });
  }

  private batch({ body }: AdoCall): Response {
    const ids = body?.["ids"] as number[];
    const named = body?.["fields"] as string[] | undefined;
    const expand = body?.["$expand"];
    if (ids.length > 200 || (named !== undefined && expand !== undefined))
      return Response.json({}, { status: 400 });
    // The parent is a link: only "everything" or its own name brings it.
    const shown = (fields: Record<string, unknown>): Record<string, unknown> => {
      if (named !== undefined)
        return Object.fromEntries(Object.entries(fields).filter(([name]) => named.includes(name)));
      return expand === "all" ? fields : withoutParent(fields);
    };
    const byId = new Map(this.current().map((c) => [c.id, c]));
    return Response.json({
      value: ids.map((id) => {
        const c = byId.get(id);
        return c === undefined ? null : { id, fields: shown(c.fields) };
      }),
    });
  }
}

export const VAULT = {
  "azure_devops.org": "acme",
  "azure_devops.token": "t",
  "azure_devops.user_id": ME,
};

/** A context over a fresh index, without the pause between requests. */
export function adoContext(
  vault: Record<string, string> = VAULT,
  db: Database = openMigratedMemoryDb(),
): { ctx: SyncContext; db: Database } {
  const ctx = syncTestContext(db, createStubVault(vault), "azure_devops");
  return { db, ctx: { ...ctx, rateLimiter: { acquire: async () => {} } as never } };
}
