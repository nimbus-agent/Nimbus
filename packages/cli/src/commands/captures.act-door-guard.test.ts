import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { actionAcceptTtyRefusal, runCapturesWith } from "./captures.ts";

describe("captures accept — act door", () => {
  const TTY = { stdin: true, stdout: true };
  const ACTION = { kind: "action", payload: { actionType: "slack.message.post" } };

  test("TTY guard: only for actions; both streams required (Review Focus 4)", () => {
    expect(actionAcceptTtyRefusal("decision", { stdin: false, stdout: false })).toBeUndefined();
    expect(actionAcceptTtyRefusal("action", { stdin: true, stdout: true })).toBeUndefined();
    expect(actionAcceptTtyRefusal("action", { stdin: false, stdout: true })).toBe(
      "nimbus captures accept requires an interactive terminal (TTY) to approve an agent-proposed action.",
    );
    expect(actionAcceptTtyRefusal("action", { stdin: true, stdout: false })).toBeDefined();
  });

  test("TTY guard fails CLOSED when captures.get names no kind", () => {
    expect(actionAcceptTtyRefusal(undefined, { stdin: false, stdout: false })).toContain(
      "may be an agent-proposed action",
    );
    expect(actionAcceptTtyRefusal(undefined, { stdin: true, stdout: false })).toBeDefined();
    expect(actionAcceptTtyRefusal(undefined, { stdin: true, stdout: true })).toBeUndefined();
  });

  test.each([
    ["null", null],
    ["no kind field", { payload: {} }],
    ["a non-string kind", { kind: 7 }],
  ])(
    "a captures.get with %s refuses a non-TTY accept before approvals.approve",
    async (_n, detail) => {
      const calls: string[] = [];
      const err: string[] = [];
      const c = {
        call: (m: string) => {
          calls.push(m);
          return Promise.resolve(m === "captures.get" ? detail : { state: "executed" });
        },
      };
      const code = await runCapturesWith(
        c as never,
        { verb: "accept", id: "cap_1", json: false },
        { out: () => {}, err: (s) => err.push(s) },
        { stdin: false, stdout: false },
      );
      expect(code).toBe(1);
      expect(calls).toEqual(["captures.get"]);
      expect(err.join("")).toContain("requires an interactive terminal");
    },
  );

  test("--json TTY refusal prints {error} on stdout and never calls approvals.approve", async () => {
    const calls: string[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const c = {
      call: (m: string) => {
        calls.push(m);
        return Promise.resolve(ACTION);
      },
    };
    const code = await runCapturesWith(
      c as never,
      { verb: "accept", id: "cap_1", json: true },
      { out: (s) => out.push(s), err: (s) => err.push(s) },
      { stdin: false, stdout: true },
    );
    expect(code).toBe(1);
    expect(calls).toEqual(["captures.get"]);
    expect(err).toEqual([]);
    expect(JSON.parse(out.join(""))).toEqual({
      error:
        "nimbus captures accept requires an interactive terminal (TTY) to approve an agent-proposed action.",
    });
  });

  test.each([
    ["piped stdin", { stdin: false, stdout: true }],
    ["redirected stdout", { stdin: true, stdout: false }],
    ["no tty info (default)", undefined],
  ])(
    "action accept with %s refuses BEFORE approvals.approve is called (Review Focus 4)",
    async (_n, tty) => {
      const calls: string[] = [];
      const err: string[] = [];
      const c = {
        call: (m: string) => {
          calls.push(m);
          return Promise.resolve(ACTION);
        },
      };
      const code = await runCapturesWith(
        c as never,
        { verb: "accept", id: "cap_1", json: false },
        { out: () => {}, err: (s) => err.push(s) },
        tty,
      );
      expect(code).toBe(1);
      expect(calls).toEqual(["captures.get"]);
      expect(err.join("")).toContain("requires an interactive terminal");
    },
  );

  test("a failed captures.get fails the accept closed: no approvals.approve call", async () => {
    const calls: string[] = [];
    const c = {
      call: (m: string) => {
        calls.push(m);
        return Promise.reject(new Error("Capture not found"));
      },
    };
    expect(
      await runCapturesWith(
        c as never,
        { verb: "accept", id: "cap_1", json: false },
        { out: () => {}, err: () => {} },
        TTY,
      ),
    ).toBe(1);
    expect(calls).toEqual(["captures.get"]);
  });

  test("a native accept with piped stdin still works (the guard is action-only)", async () => {
    const c = {
      call: (m: string) =>
        Promise.resolve(
          m === "captures.accept"
            ? { id: "cap_1", state: "accepted", nativeRef: "capture:cap_1" }
            : { kind: "decision", payload: {} },
        ),
    };
    expect(
      await runCapturesWith(
        c as never,
        { verb: "accept", id: "cap_1", json: false },
        { out: () => {}, err: () => {} },
      ),
    ).toBe(0);
  });

  test("native accept is unchanged", async () => {
    const out: string[] = [];
    const c = {
      call: (m: string) =>
        Promise.resolve(
          m === "captures.get"
            ? { kind: "decision", payload: {} }
            : { id: "cap_1", state: "accepted", nativeRef: "capture:cap_1" },
        ),
    };
    expect(
      await runCapturesWith(
        c as never,
        { verb: "accept", id: "cap_1", json: false },
        { out: (s) => out.push(s), err: () => {} },
      ),
    ).toBe(0);
    expect(out.join("")).toContain("now counts as a decision");
  });

  test("an action accept is an alias of approvals.approve: the TTY guard first, then declareKind, then approve", async () => {
    const calls: Array<[string, unknown]> = [];
    const c = {
      call: (m: string, p?: unknown) => {
        calls.push([m, p]);
        if (m === "captures.get") return Promise.resolve(ACTION);
        if (m === "approvals.approve") return Promise.resolve({ id: "cap_1", state: "executed" });
        return Promise.resolve({});
      },
    };
    const code = await runCapturesWith(
      c as never,
      { verb: "accept", id: "cap_1", json: false },
      { out: () => {}, err: () => {} },
      TTY,
    );
    expect(code).toBe(0);
    expect(calls).toEqual([
      ["captures.get", { id: "cap_1" }],
      ["session.declareKind", { kind: "cli" }],
      ["approvals.approve", { id: "cap_1" }],
    ]);
  });

  test("a rejected approval prints the gateway's reason through the alias", async () => {
    const out: string[] = [];
    const c = {
      call: (m: string) =>
        Promise.resolve(
          m === "approvals.approve"
            ? { id: "cap_1", state: "rejected", reason: "the page is under the KB parent" }
            : ACTION,
        ),
    };
    const code = await runCapturesWith(
      c as never,
      { verb: "accept", id: "cap_1", json: false },
      { out: (s) => out.push(s), err: () => {} },
      TTY,
    );
    expect(code).toBe(1);
    expect(out.join("")).toBe("[rejected] not executed: the page is under the KB parent\n");
  });

  test("a decision accept never calls approvals.approve or declares a kind", async () => {
    const calls: string[] = [];
    const c = {
      call: (m: string) => {
        calls.push(m);
        return Promise.resolve(
          m === "captures.get"
            ? { kind: "decision", payload: {} }
            : { id: "cap_1", state: "accepted", nativeRef: "capture:cap_1" },
        );
      },
    };
    await runCapturesWith(
      c as never,
      { verb: "accept", id: "cap_1", json: false },
      { out: () => {}, err: () => {} },
    );
    expect(calls).toEqual(["captures.get", "captures.accept"]);
  });

  test("accept --all --kind action still refuses and makes no call", async () => {
    const calls: string[] = [];
    const err: string[] = [];
    const c = {
      call: (m: string) => {
        calls.push(m);
        return Promise.resolve({});
      },
    };
    expect(
      await runCapturesWith(
        c as never,
        { verb: "acceptAll", kind: "action", json: false },
        { out: () => {}, err: (s) => err.push(s) },
        TTY,
      ),
    ).toBe(1);
    expect(calls).toEqual([]);
    expect(err.join("")).toContain("nimbus captures accept <id>");
  });

  test("the accept verb connects with the human consent choice", () => {
    const src = readFileSync(join(import.meta.dir, "captures.ts"), "utf8");
    expect(src).toContain('consent: { kind: "human" }');
  });
});
