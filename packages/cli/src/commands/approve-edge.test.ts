import { describe, expect, spyOn, test } from "bun:test";

import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";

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

describe("runApproveCmd against the gateway", () => {
  type Ipc = NonNullable<Parameters<typeof runApproveCmd>[1]>;

  async function run(argv: string[], reply: (method: string) => unknown) {
    const methods: string[] = [];
    const options: unknown[] = [];
    const withIpc: Ipc = async (fn, _paths, opts) => {
      options.push(opts);
      return fn({
        call: async (method: string) => {
          methods.push(method);
          const r = reply(method);
          if (r instanceof Error) throw r;
          return r;
        },
      } as never);
    };
    let out = "";
    let err = "";
    const o = spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => {
      out += String(s);
      return true;
    });
    const e = spyOn(process.stderr, "write").mockImplementation((s: string | Uint8Array) => {
      err += String(s);
      return true;
    });
    let thrown: unknown;
    try {
      await runApproveCmd(argv, withIpc);
    } catch (x) {
      thrown = x;
    } finally {
      o.mockRestore();
      e.mockRestore();
    }
    return { methods, options, out, err, thrown };
  }

  const ADD = ["add", "--workflow", "wf", "--step", "archive"];

  test("a refused add exits 1, says why on stderr and never claims a rule", async () => {
    const r = await run(ADD, () => new Error("ERR_STANDING_NOT_APPROVED"));
    expect(r.thrown).toMatchObject({ code: 1 });
    expect(r.err).toBe("ERR_STANDING_NOT_APPROVED\n");
    expect(r.out).toBe("");
  });

  test("a connection lost during --json list exits 1 with the error as the only document", async () => {
    const r = await run(["list", "--json"], () => new Error("IPC connection closed"));
    expect(r.thrown).toMatchObject({ code: 1 });
    expect(JSON.parse(r.out)).toEqual({ error: "IPC connection closed" });
    expect(r.err).toBe("");
  });

  test("add and resume wait for the owner's answer; revoke keeps the short default", async () => {
    const rule = () => ({ rule: { id: "sr_1" } });
    const long = { requestTimeoutMs: BATCH_RPC_TIMEOUT_MS };
    expect((await run(ADD, rule)).options).toEqual([long]);
    expect((await run(["resume", "sr_1"], rule)).options).toEqual([long]);
    const revoke = await run(["revoke", "sr_1"], rule);
    expect(revoke.options).toEqual([{}]);
    expect(revoke.thrown).toBeUndefined();
    expect(revoke.methods).toEqual(["standing.revoke"]);
    expect(revoke.out).toBe("Revoked rule sr_1.\n");
  });
});
