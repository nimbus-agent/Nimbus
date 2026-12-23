import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliExit } from "../lib/cli-exit.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { runCostCommand } from "./cost.ts";
import {
  OWNER_WRITE_TTY_REFUSAL,
  OWNER_WRITE_YES_REFUSAL,
  runCostOwnerWriteCommand,
} from "./cost-owner-write.ts";

const ID = "crn:1234:cost-anomaly/2027-01-04/AmazonEC2";
const DONE = { outcome: "executed", actionType: "datadog.budget.create", target: "payments" };
const INPUT = { name: "payments", entries: [{ month: "2027-01", amount: 10 }] };

let dir: string;
const file = (name: string, text: string): string => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};
let budget: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-cost-owner-write-"));
  budget = file("budget.json", `\uFEFF${JSON.stringify(INPUT)}`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function run(argv: readonly string[], reply: unknown = DONE, tty = [true, true]) {
  const calls: { method: string; params: unknown }[] = [];
  const connections: unknown[] = [];
  let out = "";
  let err = "";
  const call = async <T>(method: string, params?: unknown): Promise<T> => {
    calls.push({ method, params });
    if (method === "cost.ownerWrite" && reply instanceof Error) throw reply;
    return (method === "cost.ownerWrite" ? reply : {}) as T;
  };
  const code = await runCostOwnerWriteCommand(argv, {
    sink: {
      out: (s) => {
        out += s;
      },
      err: (s) => {
        err += s;
      },
    },
    tty: { stdin: tty[0] === true, stdout: tty[1] === true },
    connect: (go, options) => {
      connections.push(options);
      return go({ call });
    },
  });
  return { code, out, err, calls, connections };
}

const create = (...more: string[]) => ["budget", "create", "datadog", ...more];
const answer = (...more: string[]) => ["anomaly", "answer", ID, ...more];

describe("refused here, with nothing sent", () => {
  test.each([
    [["budget"], "nimbus cost budget takes: create <service>"],
    [["budget", "delete", "aws", "--file", "x"], "nimbus cost budget takes: create <service>"],
    [create(), "--file is required"],
    [create("--file"), "--file needs a path"],
    [create("--file", "a", "--file", "b"), "--file given twice"],
    [create("more", "--file", "a"), "unexpected argument more"],
    [create("--file", "a", "--force"), "unknown option --force"],
    [["anomaly", "answer", ID], "nimbus cost anomaly takes: answer"],
    [answer("maybe"), "unknown answer maybe"],
    [answer("toString"), "unknown answer toString"],
    [answer("yes", "no"), "unexpected argument no"],
    [answer("yes", "--file", "a"), "--file is only for a budget"],
    [create("--file", "a", "--yes"), OWNER_WRITE_YES_REFUSAL],
    [answer("yes", "-y"), OWNER_WRITE_YES_REFUSAL],
    [answer("yes", "--script-consent-source=auto"), OWNER_WRITE_YES_REFUSAL],
  ])("%o", async (argv, message) => {
    const r = await run(argv);
    expect([r.code, r.calls, r.connections]).toEqual([2, [], []]);
    expect(r.err).toContain(message);
    expect(r.err).toContain("Usage: nimbus cost budget create");
  });

  test("without a terminal on both ends", async () => {
    for (const tty of [
      [false, true],
      [true, false],
    ]) {
      const r = await run(create("--file", budget), DONE, tty);
      expect([r.code, r.connections, r.err]).toEqual([2, [], `${OWNER_WRITE_TTY_REFUSAL}\n`]);
    }
  });

  test("a file that is not one JSON object of a sane size", async () => {
    const files: [string, string][] = [
      [join(dir, "missing.json"), "could not be opened"],
      [file("broken.json", "{"), "not valid JSON"],
      [file("list.json", "[]"), "must hold one JSON object"],
      [file("null.json", "null"), "must hold one JSON object"],
      [file("big.json", JSON.stringify({ name: "x".repeat(256 * 1024) })), "too large"],
    ];
    for (const [path, why] of files) {
      const r = await run(create("--file", path));
      expect([r.code, r.connections]).toEqual([2, []]);
      expect(r.err).toContain(`${why}. Nothing was sent.`);
    }
    const folder = await run(create("--file", dir));
    expect([folder.code, folder.connections]).toEqual([2, []]);
  });

  test("nimbus cost hands both over, and leaves its other commands alone", async () => {
    for (const argv of [["budget"], ["anomaly"]]) {
      const err = await runCostCommand(argv).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CliExit);
      expect((err as CliExit).code).toBe(2);
    }
    const other = await runCostCommand(["nothing"]).catch((e: unknown) => e);
    expect((other as CliExit).code).toBe(1);
  });
});

describe("the call", () => {
  test("a budget: the file's object, on a connection only a person answers", async () => {
    const r = await run(create("--file", budget), { ...DONE, created: "b-1" });
    expect(r.connections).toEqual([
      { consent: { kind: "human" }, requestTimeoutMs: BATCH_RPC_TIMEOUT_MS },
    ]);
    expect(r.calls.map((c) => c.method)).toEqual(["session.declareKind", "cost.ownerWrite"]);
    expect(r.calls[1]?.params).toEqual({
      change: "budget.create",
      service: "datadog",
      input: INPUT,
    });
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(r.out).toBe("Done: datadog.budget.create on payments.\nNew budget: b-1\n");
  });

  test.each([
    ["yes", "YES"],
    ["no", "NO"],
    ["expected", "EXPECTED"],
  ])("an anomaly answered %s", async (word, value) => {
    const r = await run(answer(word));
    expect(r.calls[1]?.params).toEqual({
      change: "anomaly.answer",
      anomalyId: ID,
      answer: value,
    });
  });

  test("not approved, refused and failed each exit 1 and say what happened, without terminal codes", async () => {
    const reason = "the text \u001b[31mdid not match";
    const no = await run(answer("yes"), { ...DONE, outcome: "rejected", reason });
    expect([no.code, no.out]).toEqual([1, ""]);
    expect(no.err).toStartWith("Not sent: the text ");
    expect(no.err).not.toContain("\u001b");
    const refused = await run(answer("yes"), { ...DONE, outcome: "refused", reason: "bad name" });
    expect([refused.code, refused.err]).toEqual([1, "Refused (nothing was sent): bad name\n"]);
    const failed = await run(answer("yes"), new Error("vendor \u001b[2Jsaid no"));
    expect(failed.code).toBe(1);
    expect(failed.err).not.toContain("\u001b");
    const json = await run(answer("yes", "--json"), { ...DONE, outcome: "rejected", reason: "no" });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toEqual({ ...DONE, outcome: "rejected", reason: "no" });
  });
});
