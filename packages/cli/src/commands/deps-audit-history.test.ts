import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { CliExit } from "../lib/cli-exit.ts";
import { DEPS_USAGE, runDeps } from "./deps.ts";
import {
  DEPS_AUDIT_HISTORY_USAGE,
  type DepsAuditHistoryIpc,
  depsAuditHistoryParams,
  parseDepsAuditHistoryArgs,
  runDepsAuditHistoryCli,
  runDepsAuditHistoryWith,
} from "./deps-audit-history.ts";

describe("parseDepsAuditHistoryArgs", () => {
  test("a package, --service and --json in any order", () => {
    expect(parseDepsAuditHistoryArgs(["lodash"])).toEqual({ pkg: "lodash", json: false });
    expect(parseDepsAuditHistoryArgs(["--json", "--service", " pay ", " lodash "])).toEqual({
      pkg: "lodash",
      service: "pay",
      json: true,
    });
  });

  test("a package is required; --service needs a value; unknown flags and a second package are refused", () => {
    expect(() => parseDepsAuditHistoryArgs([])).toThrow("a package is required");
    expect(() => parseDepsAuditHistoryArgs(["  "])).toThrow("a package is required");
    expect(() => parseDepsAuditHistoryArgs(["lodash", "--service"])).toThrow(
      "--service requires a value",
    );
    expect(() => parseDepsAuditHistoryArgs(["lodash", "--service", "--json"])).toThrow(
      "--service requires a value",
    );
    expect(() => parseDepsAuditHistoryArgs(["lodash", "--service", " "])).toThrow(
      "--service requires a value",
    );
    expect(() => parseDepsAuditHistoryArgs(["lodash", "--offline"])).toThrow(
      "unknown flag --offline",
    );
    expect(() => parseDepsAuditHistoryArgs(["lodash", "react"])).toThrow("one package at most");
  });

  test("the params never carry --json", () => {
    expect(depsAuditHistoryParams({ pkg: "lodash", json: true })).toEqual({ pkg: "lodash" });
    expect(depsAuditHistoryParams({ pkg: "lodash", service: "pay", json: false })).toEqual({
      pkg: "lodash",
      service: "pay",
    });
  });
});

function recorder(reply: unknown | Error) {
  const calls: { method: string; params: unknown }[] = [];
  const ipc: DepsAuditHistoryIpc = {
    call: async (method, params) => {
      calls.push({ method, params });
      if (reply instanceof Error) throw reply;
      return method === "session.declareKind" ? { ok: true } : reply;
    },
  };
  const out: string[] = [];
  const err: string[] = [];
  return {
    calls,
    ipc,
    out,
    err,
    sink: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) },
  };
}

describe("runDepsAuditHistoryWith", () => {
  test("prints the gateway's Markdown, control characters dropped", async () => {
    const r = recorder({ markdown: "# Version history of lodash\u001b[31m\n- x" });
    expect(await runDepsAuditHistoryWith(r.ipc, { pkg: "lodash", json: false }, r.sink)).toBe(0);
    expect(r.calls).toEqual([{ method: "deps.auditHistory", params: { pkg: "lodash" } }]);
    expect(r.out).toEqual(["# Version history of lodash[31m\n- x\n"]);
  });

  test("--json prints the reply verbatim", async () => {
    const r = recorder({ kind: "deps_audit_history", markdown: "m" });
    expect(await runDepsAuditHistoryWith(r.ipc, { pkg: "lodash", json: true }, r.sink)).toBe(0);
    expect(JSON.parse(r.out.join(""))).toEqual({ kind: "deps_audit_history", markdown: "m" });
  });

  test("a reply with no Markdown and a gateway error both exit 1 on stderr", async () => {
    for (const reply of [null, "text", {}]) {
      const r = recorder(reply);
      expect(await runDepsAuditHistoryWith(r.ipc, { pkg: "x", json: false }, r.sink)).toBe(1);
      expect(r.err.join("")).toContain("carried no history");
    }
    const r = recorder(new Error("deps.auditHistory: unknown service 'nope'\u0007"));
    expect(await runDepsAuditHistoryWith(r.ipc, { pkg: "x", json: false }, r.sink)).toBe(1);
    expect(r.err).toEqual(["deps.auditHistory: unknown service 'nope'\n"]);
    const s = recorder("x");
    s.ipc.call = async () => {
      throw "plain";
    };
    expect(await runDepsAuditHistoryWith(s.ipc, { pkg: "x", json: false }, s.sink)).toBe(1);
    expect(s.err).toEqual(["plain\n"]);
  });
});

describe("runDepsAuditHistoryCli", () => {
  test("declares the CLI kind first, then calls; a failure is a CliExit", async () => {
    const r = recorder({ markdown: "ok\n" });
    await runDepsAuditHistoryCli(["lodash"], { withIpc: (fn) => fn(r.ipc), sink: r.sink });
    expect(r.calls.map((c) => c.method)).toEqual(["session.declareKind", "deps.auditHistory"]);
    expect(r.out).toEqual(["ok\n"]);
    const bad = recorder({});
    await expect(
      runDepsAuditHistoryCli(["lodash"], { withIpc: (fn) => fn(bad.ipc), sink: bad.sink }),
    ).rejects.toBeInstanceOf(CliExit);
  });
});

describe("runDeps audit-history", () => {
  let out: string[];
  const write = process.stdout.write.bind(process.stdout);
  beforeEach(() => {
    out = [];
    process.stdout.write = ((chunk: string) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
  });
  afterEach(() => {
    process.stdout.write = write;
  });

  test("the group usage lists it; its --help prints its own usage without contacting the gateway", async () => {
    expect(DEPS_USAGE).toContain("audit-history <pkg> [--service <id>] [--json]");
    await runDeps(["audit-history", "lodash", "-h"]);
    expect(out).toEqual([`${DEPS_AUDIT_HISTORY_USAGE}\n`]);
  });

  test("hands every argument after it to the audit-history run, not the update run", async () => {
    const seen: string[][] = [];
    await runDeps(
      ["audit-history", "lodash", "--json"],
      async () => {
        throw new Error("update must not run");
      },
      async (rest) => {
        seen.push(rest);
      },
    );
    expect(seen).toEqual([["lodash", "--json"]]);
  });
});
