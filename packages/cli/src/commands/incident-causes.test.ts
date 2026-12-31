import { describe, expect, test } from "bun:test";
import type { IPCClient } from "../ipc-client/index.ts";
import {
  type CauseReport,
  parseCausesArgs,
  runCausesWith,
  type TruthCount,
} from "./incident-causes.ts";

const NOTHING: TruthCount = {
  known: 0,
  unlisted: 0,
  outdated: 0,
  severalUndone: 0,
  comparable: 0,
  was: { last: 0, earlier: 0, dependency: 0, none: 0 },
  rules: null,
};
const REPORT: CauseReport = {
  truncated: false,
  closed: 0,
  notRead: 0,
  withoutCandidates: 0,
  unavailable: 0,
  workedOutNow: 0,
  byTruth: { marked: NOTHING, undone_by_people: NOTHING, undone_by_nimbus: NOTHING },
};

async function run(reply: unknown, argv: string[] = []) {
  const [out, err]: [string[], string[]] = [[], []];
  const calls: unknown[] = [];
  const call = async (method: string, params: unknown) => {
    if (method === "session.declareKind") return {};
    calls.push([method, params]);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const a = parseCausesArgs(argv);
  if (a === undefined) throw new Error("usage");
  const code = await runCausesWith({ call } as unknown as Pick<IPCClient, "call">, a, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  return { code, calls, out: out.join(""), err: err.join("") };
}

const END = [
  "How to read this: Nimbus offers a rollback only for the last deployment, so its own rollbacks favour that one.",
  "You mark a cause after seeing the list in the order in use, which favours what stands first.",
  "Timing only, not a proven cause.",
  "",
].join("\n");

describe("nimbus incident causes", () => {
  test("usage", () => {
    expect(parseCausesArgs([])).toEqual({ json: false });
    expect(parseCausesArgs(["--since", "30", "--json"])).toEqual({ json: true, sinceDays: 30 });
    for (const bad of [
      ["x"],
      ["--since"],
      ["--since", "0"],
      ["--since", "3651"],
      ["--since", "1d"],
      ["--since", "1", "--since", "2"],
      ["--nope"],
    ]) {
      expect(parseCausesArgs(bad), bad.join(" ")).toBeUndefined();
    }
  });

  test("enough marks, too few that were undone, and none by Nimbus, word for word", async () => {
    const { out, code, calls } = await run({
      ...REPORT,
      closed: 40,
      notRead: 1,
      withoutCandidates: 9,
      unavailable: 2,
      workedOutNow: 6,
      byTruth: {
        marked: {
          known: 15,
          unlisted: 1,
          outdated: 2,
          severalUndone: 0,
          comparable: 12,
          was: { last: 7, earlier: 3, dependency: 1, none: 1 },
          rules: { newest: 7, skip_unsuccessful: 8, skip_same_commit: 6 },
        },
        undone_by_people: {
          ...NOTHING,
          known: 6,
          severalUndone: 2,
          comparable: 4,
          was: { last: 3, earlier: 1, dependency: 0, none: 0 },
        },
        undone_by_nimbus: NOTHING,
      },
    } satisfies CauseReport);
    expect(code).toBe(0);
    expect(calls).toEqual([["incident.causes", {}]]);
    expect(out).toBe(
      [
        "Which deployment was the cause: closed incidents of the last 365 days, 40",
        "  9 without a listed deployment, 2 whose service is not in the settings, 1 that could not be read.",
        "  For 6 older ones the list was worked out now, so it may differ from what the index held then.",
        "",
        "Marked by you: 15",
        "  1 names a deployment that is no longer listed.",
        "  2 say none of an earlier version of the list.",
        "  12 with one answer and two or more deployments to choose from:",
        "  The last deployment was right in 7 of 12, an earlier one in 3, one of a service it depends on in 1, none of them in 1.",
        "  Tried on the same 12 incidents:",
        "    the last deployment (the order in use): 7 of 12",
        "    the last one not reported as failed or cancelled: 8 of 12",
        "    the last one that brought a new commit: 6 of 12",
        "",
        "Undone by people before the incident closed (an earlier commit deployed again, or a merged revert): 6",
        "  In 2 several deployments were undone, which does not say which one it was.",
        "  4 with one answer and two or more deployments to choose from:",
        "  The last deployment was right in 3 of 4, an earlier one in 1, one of a service it depends on in 0, none of them in 0.",
        "  Not enough data yet to compare other orders: 4 of the 10 incidents needed.",
        "",
        "Undone by a rollback that Nimbus ran: 0",
        "",
        END,
      ].join("\n"),
    );
  });

  test("no data is an answer: exit 0, and how to give one", async () => {
    const { out, code } = await run(REPORT, ["--since", "7"]);
    expect(code).toBe(0);
    expect(out).toContain("closed incidents of the last 7 days, 0\n");
    expect(out).toContain("nimbus incident postmortem <id>");
    expect(out).toEndWith(END);
  });

  test("says when more were there than it read", async () => {
    const { out } = await run({ ...REPORT, truncated: true, closed: 2_000 });
    expect(out).toContain("There are more: only the 2000 newest were read.");
  });

  test("no percentage and no proven cause, whatever the numbers", async () => {
    const { out } = await run(REPORT);
    expect(out).not.toMatch(/%|caused by|root cause|confidence/i);
  });

  test("--json prints the reply and sends the days", async () => {
    const r = await run(REPORT, ["--json", "--since", "30"]);
    expect(JSON.parse(r.out)).toEqual(REPORT);
    expect(r.calls).toEqual([["incident.causes", { sinceDays: 30 }]]);
  });

  test("an older gateway, and a refusal, are one plain line and exit 1", async () => {
    const old = Object.assign(new Error("Method not found: incident.causes"), { code: -32601 });
    const r = await run(old);
    expect(r).toMatchObject({ code: 1, out: "" });
    expect(r.err).toBe(
      "The running gateway is older than this command; restart it (nimbus stop, then nimbus start).\n",
    );
    expect((await run(new Error("bad\u001b[2J"))).err).toBe("bad [2J\n");
  });
});
