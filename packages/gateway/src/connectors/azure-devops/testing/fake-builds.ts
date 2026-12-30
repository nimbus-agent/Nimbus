/** The builds of the made-up organization, answered as the real service does (checked against it on 2026-12-30). */

import type { AdoCall } from "./fake-azure-devops.ts";

type Raw = Record<string, unknown>;

const MINUTE = 60_000;
export const RUNNING = { status: "inProgress", result: undefined, finishTime: undefined };

const iso = (ms: number): string => new Date(ms).toISOString();
const timeOf = (build: Raw, key: string): number => Date.parse(String(build[key]));

export class FakeBuilds {
  readonly #all = new Map<number, { readonly project: string; readonly raw: Raw }>();
  /** Answers every question about builds with this status, when set. */
  status: number | undefined;

  constructor(private readonly now: number) {}

  /** A build of code on GitHub that finished well an hour ago, when nothing else is said. */
  put(id: number, project: string, change: Raw = {}): void {
    const at = this.now - 60 * MINUTE;
    this.#all.set(id, {
      project,
      raw: {
        id,
        buildNumber: `20261230.${String(id)}`,
        status: "completed",
        result: "succeeded",
        reason: "individualCI",
        queueTime: iso(at - 10 * MINUTE),
        startTime: iso(at - 9 * MINUTE),
        finishTime: iso(at),
        sourceBranch: "refs/heads/main",
        sourceVersion: String(id).padStart(40, "0"),
        definition: { id: 7, name: "Deploy shop", path: "\\" },
        repository: { id: "acme/shop", type: "GitHub", url: "https://github.com/acme/shop" },
        ...this.#all.get(id)?.raw,
        ...change,
      },
    });
  }

  remove(id: number): void {
    this.#all.delete(id);
  }

  answer(project: string, { path, query }: AdoCall): Response {
    if (this.status !== undefined) return Response.json({}, { status: this.status });
    const single = /\/builds\/(\d+)$/.exec(path)?.[1];
    if (single !== undefined) {
      const found = this.#all.get(Number(single));
      return found?.project === project
        ? Response.json(found.raw)
        : Response.json({}, { status: 404 });
    }
    const mine = [...this.#all.values()].filter((b) => b.project === project).map((b) => b.raw);
    const ids = query["buildIds"]?.split(",").map(Number);
    if (ids !== undefined) {
      return Response.json({ value: mine.filter((b) => ids.includes(Number(b["id"]))) });
    }
    const statuses = query["statusFilter"]?.split(",") ?? [];
    const found = mine.filter((b) => statuses.includes(String(b["status"])));
    return query["queryOrder"] === "queueTimeDescending"
      ? this.page(
          found.sort((a, b) => timeOf(b, "queueTime") - timeOf(a, "queueTime")),
          "queueTime",
          query,
        )
      : this.finished(found, query);
  }

  /** A mark is the finish time of the first one that was not sent. One that is no time is not refused but ignored. */
  private finished(found: Raw[], query: Readonly<Record<string, string>>): Response {
    const mark = Date.parse(query["continuationToken"] ?? "");
    const from = Number.isNaN(mark) ? Date.parse(query["minTime"] ?? "") : mark;
    return this.page(
      found
        .filter((b) => timeOf(b, "finishTime") >= from)
        .sort((a, b) => timeOf(a, "finishTime") - timeOf(b, "finishTime")),
      "finishTime",
      query,
    );
  }

  private page(rows: Raw[], key: string, query: Readonly<Record<string, string>>): Response {
    const top = Number(query["$top"]);
    const next = rows[top];
    const headers: Record<string, string> =
      next === undefined ? {} : { "x-ms-continuationtoken": String(next[key]) };
    return Response.json({ value: rows.slice(0, top) }, { headers });
  }
}
