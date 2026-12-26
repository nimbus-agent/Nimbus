import { describe, expect, test } from "bun:test";
import {
  parseRespondArgs,
  RESPOND_TTY_REFUSAL,
  RESPOND_YES_REFUSAL,
  runSecurityRespondCommand,
} from "./security-respond.ts";

const SUSPEND = ["suspend", "00u118oQYT4TBGuay0g4", "--login", "sam@example.test"];
const DONE = { outcome: "executed", target: "inc-1", actionType: "firehydrant.incident.close" };

async function run(argv: readonly string[], reply: unknown = DONE, terminal = true) {
  const calls: { method: string; params: unknown }[] = [];
  let out = "";
  let err = "";
  const call = async <T>(method: string, params?: unknown): Promise<T> => {
    calls.push({ method, params });
    if (method === "security.respond" && reply instanceof Error) throw reply;
    return (method === "security.respond" ? reply : {}) as T;
  };
  const code = await runSecurityRespondCommand(argv, {
    sink: {
      out: (s) => {
        out += s;
      },
      err: (s) => {
        err += s;
      },
    },
    tty: { stdin: terminal, stdout: true },
    connect: (go) => go({ call }),
  });
  return { code, out, err, calls };
}

describe("the arguments", () => {
  test("a change, a target, a login", () => {
    expect(parseRespondArgs([...SUSPEND, "--json"])).toEqual({
      change: "suspend",
      target: "00u118oQYT4TBGuay0g4",
      login: "sam@example.test",
      json: true,
    });
    expect(parseRespondArgs(["close", "inc-1"])).toEqual({
      change: "close",
      target: "inc-1",
      json: false,
    });
  });

  test.each([
    [[], "a change and its target are required"],
    [["close"], "a change and its target are required"],
    [["close", "a", "b"], "unexpected argument b"],
    [["delete", "a"], "unknown change delete"],
    [["close", "a", "--force"], "unknown option --force"],
    [["suspend", "a", "--login"], "--login needs a value"],
    [["suspend", "a", "--login", "b", "--login", "c"], "--login given twice"],
    [["close", "a", "--yes"], RESPOND_YES_REFUSAL],
    [["close", "a", "-y"], RESPOND_YES_REFUSAL],
    [["close", "a", "--script-consent-source=auto"], RESPOND_YES_REFUSAL],
  ])("%o is a usage error, and nothing is called", async (argv, message) => {
    const r = await run(argv);
    expect([r.code, r.calls]).toEqual([2, []]);
    expect(r.err).toContain(message);
    expect(r.err).toContain("Usage: nimbus security respond");
  });

  test("without a terminal nothing is called", async () => {
    const r = await run(SUSPEND, DONE, false);
    expect([r.code, r.calls, r.err]).toEqual([2, [], `${RESPOND_TTY_REFUSAL}\n`]);
  });
});

describe("the call", () => {
  test("declares its kind first, then sends only the change", async () => {
    const r = await run([...SUSPEND, "--json"]);
    expect(r.calls.map((c) => c.method)).toEqual(["session.declareKind", "security.respond"]);
    expect(r.calls[1]?.params).toEqual({
      change: "suspend",
      target: "00u118oQYT4TBGuay0g4",
      login: "sam@example.test",
    });
  });

  test("done, with the connector's note", async () => {
    const r = await run(["close", "inc-1"], { ...DONE, note: "Sessions \u001b[31mmay stay open." });
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(r.out).toStartWith("Done: firehydrant.incident.close on inc-1.\n");
    expect(r.out).not.toContain("\u001b");
  });

  test("sent but not seen is never called done, and exits 1 with --json too", async () => {
    const reply = { ...DONE, status: "unconfirmed" };
    const r = await run(["close", "inc-1"], reply);
    expect([r.code, r.out]).toEqual([1, ""]);
    expect(r.err).toContain("Sent, but not confirmed");
    const json = await run(["close", "inc-1", "--json"], reply);
    expect([json.code, JSON.parse(json.out)]).toEqual([1, reply]);
  });

  test.each([
    [{ ...DONE, outcome: "rejected", reason: "declined" }, "Not sent: declined\n"],
    [{ ...DONE, outcome: "refused" }, "Refused (nothing was sent): no reason given\n"],
    [new Error("ERR_SECURITY_RESPOND_FAILED: 403"), "ERR_SECURITY_RESPOND_FAILED: 403\n"],
  ])("%o exits 1", async (reply, message) => {
    const r = await run(["close", "inc-1"], reply);
    expect([r.code, r.out, r.err]).toEqual([1, "", message]);
  });
});
