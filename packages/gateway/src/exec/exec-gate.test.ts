import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NimbusCodeExecutionToml } from "../config/nimbus-toml.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { SandboxRunner } from "../platform/sandbox/sandbox-runner.ts";
import type { ExecApprovalInput } from "./exec-consent-broker.ts";
import { type ExecGateDeps, type RunExecutionRequest, runExecution } from "./exec-gate.ts";

function makeTestDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 36);
  return db;
}

const CONFIG: NimbusCodeExecutionToml = {
  enabled: true,
  maxWallClockMs: 1000,
  maxOutputBytes: 1024,
  allowedRuntimes: ["bun"],
};

/**
 * A runner that RECORDS whether it was ever asked to spawn, and throws if it was.
 *
 * The refusal tests assert on this spy rather than on an absent side effect: a test that passes
 * because nothing happened is the recurring failure shape in this repo, and it would pass just as
 * happily with the guard deleted.
 */
function spyRunner(active = true): { calls: string[]; runner: SandboxRunner } {
  const calls: string[] = [];
  return {
    calls,
    runner: {
      platform: process.platform as "linux" | "darwin" | "win32",
      spawn: (cmd: string) => {
        calls.push(cmd);
        throw new Error("spawn should not have been reached");
      },
      isFullyActive: () => active,
      // Non-null even when fully active -- exactly what the real Windows runner does.
      degradedReason: () => (active ? "windows per-host caveat" : "helper missing"),
      canConfine: () => (active ? null : "helper missing"),
    },
  };
}

function makeDeps(over: Partial<ExecGateDeps> = {}): { spy: string[]; deps: ExecGateDeps } {
  const spy = spyRunner();
  const deps: ExecGateDeps = {
    runner: spy.runner,
    config: CONFIG,
    enforced: { capabilitiesDisabled: new Set<string>() },
    requestApproval: async () => true,
    db: makeTestDb(),
    readFile: () => "console.log(1)",
    now: () => 1_700_000_000_000,
    newId: () => "e1",
    ...over,
  };
  return { spy: spy.calls, deps };
}

const CWD = process.platform === "win32" ? "C:\\tmp" : "/tmp";
const REQ: RunExecutionRequest = {
  code: "console.log(1)",
  fsRead: [],
  fsWrite: [],
  cwd: CWD,
};

function auditRows(db: Database): Array<{ hitl_status: string; action_json: string }> {
  return db
    .query(
      `SELECT hitl_status, action_json FROM audit_log WHERE action_type = 'code.execute' ORDER BY id`,
    )
    .all() as Array<{ hitl_status: string; action_json: string }>;
}

describe("runExecution (I33)", () => {
  test("refuses when the capability is DISABLED BY CONFIG, before consent", async () => {
    let asked = false;
    const { spy, deps } = makeDeps({
      config: { ...CONFIG, enabled: false },
      requestApproval: async () => {
        asked = true;
        return true;
      },
    });
    const out = await runExecution(REQ, deps);
    expect(out.status).toBe("refused");
    // Never prompted: a disabled capability must not advertise its own existence.
    expect(asked).toBe(false);
    expect(spy).toEqual([]);
  });

  test("refuses when ORG POLICY disables code_execution", async () => {
    const { spy, deps } = makeDeps({
      enforced: { capabilitiesDisabled: new Set(["code_execution"]) },
    });
    const out = await runExecution(REQ, deps);
    expect(out.status).toBe("refused");
    expect(spy).toEqual([]);
  });

  test("a DENIED approval spawns NOTHING", async () => {
    const { spy, deps } = makeDeps({ requestApproval: async () => false });
    const out = await runExecution(REQ, deps);
    expect(out.status).toBe("denied");
    expect(spy).toEqual([]);
  });

  test("refuses when the runner is NOT fully active", async () => {
    const s = spyRunner(false);
    const { deps } = makeDeps({ runner: s.runner });
    const out = await runExecution(REQ, deps);
    expect(out.status).toBe("refused");
    expect(s.calls).toEqual([]);
  });

  test("does NOT refuse merely because degradedReason() is non-null (the Windows trap)", async () => {
    // isFullyActive() is true while degradedReason() returns the accepted per-host caveat. A gate
    // keyed on degradedReason() === null would refuse every Windows execution, forever.
    const { deps } = makeDeps({ requestApproval: async () => false });
    const out = await runExecution(REQ, deps);
    // "denied" means it reached consent -- i.e. it was NOT refused on sandbox posture.
    expect(out.status).toBe("denied");
  });

  test("a requested NETWORK grant is refused", async () => {
    const { spy, deps } = makeDeps();
    const out = await runExecution({ ...REQ, network: ["example.com"] }, deps);
    expect(out.status).toBe("refused");
    expect(spy).toEqual([]);
  });

  test("a RELATIVE fs grant is refused, not resolved", async () => {
    const { spy, deps } = makeDeps();
    const out = await runExecution({ ...REQ, fsRead: ["./src"] }, deps);
    expect(out.status).toBe("refused");
    expect(spy).toEqual([]);
  });

  test("an unknown runtime id is refused", async () => {
    const { spy, deps } = makeDeps();
    const out = await runExecution({ ...REQ, runtimeId: "cobol" }, deps);
    expect(out.status).toBe("refused");
    expect(spy).toEqual([]);
  });

  test("a runtime absent from allowed_runtimes is refused", async () => {
    const { spy, deps } = makeDeps({ config: { ...CONFIG, allowedRuntimes: [] } });
    const out = await runExecution(REQ, deps);
    expect(out.status).toBe("refused");
    expect(spy).toEqual([]);
  });

  test("supplying neither code nor filePath is refused", async () => {
    const { deps } = makeDeps();
    const out = await runExecution({ fsRead: [], fsWrite: [], cwd: CWD }, deps);
    expect(out.status).toBe("refused");
  });

  test("--file is read ONCE: bytes mutated after approval do not execute", async () => {
    let reads = 0;
    const bodies = ["APPROVED", "SWAPPED"];
    let approvedBody = "";
    const { deps } = makeDeps({
      readFile: () => bodies[Math.min(reads++, 1)] as string,
      requestApproval: async (input: ExecApprovalInput) => {
        approvedBody = input.codeBody;
        return false; // stop before spawn; we assert only on what was read and shown
      },
    });
    await runExecution({ fsRead: [], fsWrite: [], cwd: CWD, filePath: join(CWD, "s.ts") }, deps);
    expect(approvedBody).toBe("APPROVED");
    expect(reads).toBe(1);
  });

  test("the approval prompt carries the RESOLVED grants, including empty network", async () => {
    let seen: ExecApprovalInput | undefined;
    const { deps } = makeDeps({
      requestApproval: async (i: ExecApprovalInput) => {
        seen = i;
        return false;
      },
    });
    await runExecution({ ...REQ, fsRead: [CWD] }, deps);
    expect(seen?.grants.network).toEqual([]);
    expect(seen?.grants.fsRead).toContain(CWD);
    expect(seen?.codeBody).toBe("console.log(1)");
  });

  test("an oversized body is REFUSED before consent, never truncated", async () => {
    // The body travels as a command-line argument, so an oversized one would be cut by the Windows
    // helper's buffer. Running a PREFIX of someone's script is far worse than refusing all of it.
    let asked = false;
    const { spy, deps } = makeDeps({
      requestApproval: async () => {
        asked = true;
        return true;
      },
    });
    const out = await runExecution({ ...REQ, code: "x".repeat(16_385) }, deps);
    expect(out.status).toBe("refused");
    if (out.status !== "refused") throw new Error("unreachable");
    expect(out.code).toBe("ERR_EXEC_CODE_TOO_LARGE");
    expect(asked).toBe(false);
    expect(spy).toEqual([]);
  });

  test("a body exactly at the cap is accepted", async () => {
    // Off-by-one guard: the cap is a maximum, not a threshold one below it.
    const { deps } = makeDeps({ requestApproval: async () => false });
    const out = await runExecution({ ...REQ, code: "x".repeat(16_384) }, deps);
    expect(out.status).toBe("denied");
  });

  test("a failure AFTER approval is audited as approved, not as refused-before-consent", async () => {
    // The catch is unconditional, so a spawn/runner failure once the owner has said yes must not
    // record `refused_before_consent`: an auditor reading that concludes no consent was sought and
    // nothing started, when the owner approved and a process may already have run.
    const throwingRunner: SandboxRunner = {
      platform: process.platform as "linux" | "darwin" | "win32",
      spawn: () => {
        throw new Error("spawn blew up after approval");
      },
      isFullyActive: () => true,
      degradedReason: () => null,
      canConfine: () => null,
    };
    const { deps } = makeDeps({ runner: throwingRunner, requestApproval: async () => true });
    const out = await runExecution(REQ, deps);
    expect(out.status).toBe("refused");

    const rows = auditRows(deps.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitl_status).toBe("approved");
    const payload = JSON.parse(rows[0]?.action_json ?? "{}") as Record<string, unknown>;
    expect(payload["outcome"]).toBe("failed_after_approval");
    // The approved body is still recorded — it is what the owner consented to.
    expect(payload["codeBody"]).toBe("console.log(1)");
  });

  test("a failure BEFORE approval still records refused_before_consent", async () => {
    // The other side: the distinction is only worth anything if both directions are right.
    const { deps } = makeDeps({ config: { ...CONFIG, enabled: false } });
    await runExecution(REQ, deps);
    const payload = JSON.parse(auditRows(deps.db)[0]?.action_json ?? "{}") as Record<
      string,
      unknown
    >;
    expect(payload["outcome"]).toBe("refused_before_consent");
  });

  test("the gate writes NO file anywhere, on denial or otherwise", async () => {
    // The body is passed inline, so there is no scratch file to leak on a denial, race the spawn,
    // or let another local user read or swap between approval and execution. This guards against
    // reintroducing one.
    const before = readdirSync(tmpdir()).filter((d) => d.startsWith("nimbus-exec-"));
    const { deps } = makeDeps({ requestApproval: async () => false });
    await runExecution(REQ, deps);
    const after = readdirSync(tmpdir()).filter((d) => d.startsWith("nimbus-exec-"));
    expect(after).toHaveLength(before.length);
  });

  test("appends exactly one code.execute audit row on denial", async () => {
    const { deps } = makeDeps({ requestApproval: async () => false });
    await runExecution(REQ, deps);
    const rows = auditRows(deps.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitl_status).toBe("rejected");
    const payload = JSON.parse(rows[0]?.action_json ?? "{}") as Record<string, unknown>;
    expect(payload["outcome"]).toBe("denied_by_owner");
    // The body is recorded in full: it is what the owner was asked to approve.
    expect(payload["codeBody"]).toBe("console.log(1)");
  });

  test("an unanswered prompt is `no_answer`: refused, audited rejected, never denied_by_owner", async () => {
    const { deps } = makeDeps({ requestApproval: async () => "no_answer" });
    const out = await runExecution(REQ, deps);
    expect(out).toEqual({ status: "no_answer" });
    const rows = auditRows(deps.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitl_status).toBe("rejected");
    const payload = JSON.parse(rows[0]?.action_json ?? "{}") as Record<string, unknown>;
    expect(payload["outcome"]).toBe("no_answer");
    expect(payload["reason"]).toBe("no answer (the prompt timed out)");
  });

  test("appends exactly one code.execute audit row on refusal, naming the reason", async () => {
    const { deps } = makeDeps({ config: { ...CONFIG, enabled: false } });
    await runExecution(REQ, deps);
    const rows = auditRows(deps.db);
    expect(rows).toHaveLength(1);
    // The schema CHECK allows only approved/rejected/not_required, so a refusal records `rejected`
    // and is distinguished by `outcome`. `not_required` would wrongly read as "ran without needing
    // approval" on a code.execute row.
    expect(rows[0]?.hitl_status).toBe("rejected");
    const payload = JSON.parse(rows[0]?.action_json ?? "{}") as Record<string, unknown>;
    expect(payload["outcome"]).toBe("refused_before_consent");
    expect(payload["code"]).toBe("ERR_EXEC_DISABLED");
  });

  test("a refusal is never recorded as not_required", async () => {
    // Guards the reasoning above: `not_required` on this action type is the one value an auditor
    // could read as "code ran and no approval was needed".
    for (const over of [
      { config: { ...CONFIG, enabled: false } },
      { enforced: { capabilitiesDisabled: new Set(["code_execution"]) } },
    ]) {
      const { deps } = makeDeps(over);
      await runExecution(REQ, deps);
      expect(auditRows(deps.db).every((r) => r.hitl_status !== "not_required")).toBe(true);
    }
  });

  test("an approved run spawns, captures output, and audits digests", async () => {
    // A real spawn is covered by the integration suite; here the runner is a stub that returns a
    // child which exits cleanly, so the gate's post-spawn bookkeeping is what is under test.
    const { deps } = makeDeps({ runner: stubRunnerThatExits(0, "hi") });
    const out = await runExecution(REQ, deps);
    expect(out.status).toBe("ran");
    if (out.status !== "ran") throw new Error("unreachable");
    expect(out.result.stdout).toBe("hi");
    const rows = auditRows(deps.db);
    expect(rows[0]?.hitl_status).toBe("approved");
    const payload = JSON.parse(rows[0]?.action_json ?? "{}") as Record<string, unknown>;
    expect(typeof payload["stdoutDigest"]).toBe("string");
    // BLAKE3 hex is 64 chars -- the same primitive db/audit-chain.ts uses.
    expect(payload["stdoutDigest"] as string).toHaveLength(64);
    expect(payload["exitCode"]).toBe(0);
  });

  test("the body reaches the runtime INLINE, not as a file path", async () => {
    // The whole reason Windows works: naming a file as bun's entry point fails under the
    // AppContainer even though the same sandbox lets bun read and import that very file.
    let seenArgs: string[] = [];
    const { deps } = makeDeps({
      runner: capturingRunner((a) => {
        seenArgs = a;
      }),
    });
    await runExecution(REQ, deps);
    expect(seenArgs[0]).toBe("-e");
    expect(seenArgs[1]).toBe("console.log(1)");
  });
});

/** A runner that records the argv it was handed, then exits cleanly. */
function capturingRunner(onArgs: (args: string[]) => void): SandboxRunner {
  const base = stubRunnerThatExits(0, "");
  return {
    ...base,
    spawn: (cmd, args, opts) => {
      onArgs([...args]);
      return base.spawn(cmd, args, opts);
    },
  };
}

/** A runner whose child writes `out` then exits with `code`. */
function stubRunnerThatExits(code: number, out: string): SandboxRunner {
  return {
    platform: process.platform as "linux" | "darwin" | "win32",
    spawn: (_cmd, _args, opts) => {
      // The interpreter's own directory must be granted, or the Windows AppContainer cannot read
      // bun.exe and the child dies before running a line.
      const readable = opts.policy.permissions.filesystem.read;
      expect(readable.some((p) => existsSync(p))).toBe(true);
      const { EventEmitter } = require("node:events") as typeof import("node:events");
      const { PassThrough } = require("node:stream") as typeof import("node:stream");
      const child = new EventEmitter() as never as {
        stdout: InstanceType<typeof PassThrough>;
        stderr: InstanceType<typeof PassThrough>;
        kill: () => boolean;
        emit: (e: string, v?: unknown) => boolean;
        on: (e: string, f: (v: unknown) => void) => unknown;
      };
      (child as { stdout: unknown }).stdout = new PassThrough();
      (child as { stderr: unknown }).stderr = new PassThrough();
      (child as { kill: unknown }).kill = () => true;
      queueMicrotask(() => {
        if (out !== "") child.stdout.write(out);
        child.emit("close", code);
      });
      return child as never;
    },
    isFullyActive: () => true,
    degradedReason: () => null,
    canConfine: () => null,
  };
}
