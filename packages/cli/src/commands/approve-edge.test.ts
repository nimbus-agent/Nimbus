import { describe, expect, test } from "bun:test";

import { APPROVE_USAGE, formatRuleDetail, runApproveCmd, runApproveWith } from "./approve.ts";

type Call = { method: string; params: unknown };

function client(reply: (method: string) => unknown): {
  c: { call: <T>(m: string, p?: unknown) => Promise<T> };
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    c: {
      call: async <T>(method: string, params?: unknown): Promise<T> => {
        calls.push({ method, params });
        return reply(method) as T;
      },
    },
  };
}

function sink(): {
  out: string[];
  err: string[];
  s: { out(x: string): void; err(x: string): void };
} {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, s: { out: (x) => void out.push(x), err: (x) => void err.push(x) } };
}

describe("approve edge cases", () => {
  test("show --json prints the gateway's reply untouched, without formatting a rule", async () => {
    const reply = { rule: { id: "sr_0123456789abcdef", anything: ["raw"] } };
    const { c, calls } = client(() => reply);
    const { out, err, s } = sink();
    const code = await runApproveWith(
      c,
      { verb: "show", id: "sr_0123456789abcdef", json: true },
      s,
    );
    expect(code).toBe(0);
    expect(calls).toEqual([{ method: "standing.show", params: { id: "sr_0123456789abcdef" } }]);
    expect(out.join("")).toBe(`${JSON.stringify(reply, undefined, 2)}\n`);
    expect(err).toEqual([]);
  });

  test("a show reply with a non-object rule is refused as malformed, exit 1", async () => {
    const { c } = client(() => ({ rule: "nope" }));
    const { out, err, s } = sink();
    const code = await runApproveWith(c, { verb: "show", id: "sr_1", json: false }, s);
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err).toEqual(["the gateway returned a malformed rule\n"]);
  });

  test("a show reply that is not an object at all is malformed too", async () => {
    const { c } = client(() => "just a string");
    const { err, s } = sink();
    expect(await runApproveWith(c, { verb: "show", id: "sr_1", json: false }, s)).toBe(1);
    expect(err).toEqual(["the gateway returned a malformed rule\n"]);
  });

  test("a non-Error rejection is reported as its text, with --json as an error object on stdout", async () => {
    const throwing = {
      call: async (): Promise<never> => {
        throw "socket closed";
      },
    };
    const text = sink();
    expect(await runApproveWith(throwing, { verb: "list", json: false }, text.s)).toBe(1);
    expect(text.err).toEqual(["socket closed\n"]);
    const json = sink();
    expect(await runApproveWith(throwing, { verb: "list", json: true }, json.s, true)).toBe(1);
    expect(json.out).toEqual([`${JSON.stringify({ error: "socket closed" })}\n`]);
    expect(json.err).toEqual([]);
  });

  test("a rule with no workflow name shows its workflow id in the detail", () => {
    const text = formatRuleDetail({
      id: "sr_1",
      state: "live",
      workflowName: null,
      workflowId: "wf-123",
      workflowSha256: "0123456789abcdef0123",
      stepIndex: 0,
      actionType: "connector.write",
      toolId: "github_issue_create",
      scope: {},
      window: null,
      createdAt: 0,
      expiresAt: 0,
      maxActions: 3,
      actionsUsed: 1,
      lastFiredAt: null,
    });
    expect(text).toContain("Workflow: wf-123 (content 0123456789ab)\n");
  });

  test("--yes on a verb that is not add or resume is not a --yes refusal: it falls through to the parser", async () => {
    const written: string[] = [];
    const real = process.stderr.write; // the exact original, restored in `finally`
    process.stderr.write = ((chunk: string) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      await expect(runApproveCmd(["bogus", "--yes"])).rejects.toMatchObject({ code: 2 });
    } finally {
      process.stderr.write = real;
    }
    expect(written.join("")).toBe(`${APPROVE_USAGE}\n`);
  });
});
