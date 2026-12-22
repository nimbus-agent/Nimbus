import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVALS_USAGE, runApprovalsWith } from "./approvals.ts";
import { fake, NO_TTY, ROW, sink, TTY } from "./testing/approvals.test-helpers.ts";

describe("approvals --decline-all-from", () => {
  const rows = [
    { ...ROW, id: "cap_1", label: "a b" },
    { ...ROW, id: "cap_2", label: "other" },
    { ...ROW, id: "cap_3", label: "a b" },
    { ...ROW, id: "cap_4", label: null },
    { ...ROW, id: "cap_5", label: String.raw`say \"hi\"` },
  ];

  function declineFake() {
    return fake((m) => {
      if (m === "approvals.list") return { proposals: rows };
      if (m === "approvals.decline") return { state: "rejected" };
      return {};
    });
  }

  test("declines exactly the rows with that label and prints a count", async () => {
    const f = declineFake();
    const o = sink();
    const code = await runApprovalsWith(
      f.client,
      { verb: "declineAll", label: "a b", json: false },
      o.s,
      NO_TTY,
      1,
    );
    expect(code).toBe(0);
    expect(f.calls.map(([m]) => m)).toEqual([
      "session.declareKind",
      "approvals.list",
      "approvals.decline",
      "approvals.decline",
    ]);
    expect(f.calls.slice(2).map(([, p]) => p)).toEqual([{ id: "cap_1" }, { id: "cap_3" }]);
    expect(o.out.join("")).toContain("Declined 2 proposals");
  });

  test("a label typed with quotes matches the gateway's escaped form", async () => {
    const f = declineFake();
    const o = sink();
    await runApprovalsWith(
      f.client,
      { verb: "declineAll", label: 'say "hi"', json: false },
      o.s,
      NO_TTY,
      1,
    );
    expect(f.calls.filter(([m]) => m === "approvals.decline")).toEqual([
      ["approvals.decline", { id: "cap_5" }],
    ]);
    expect(o.out.join("")).toContain("Declined 1 proposal ");
  });

  test("one argument never declines two differently-labelled agents: the typed form wins", async () => {
    // Declared labels `a"b` (wire `a\"b`) and `a\"b` (wire `a\\\"b`). The argument `a\"b` equals the
    // first one's wire form AND is the second one's declared label: only the declared match is declined.
    const bs = String.fromCodePoint(92);
    const wireOfQuote = `a${bs}"b`;
    const wireOfBackslashQuote = `a${bs}${bs}${bs}"b`;
    const f = fake((m) => {
      if (m === "approvals.list") {
        return {
          proposals: [
            { ...ROW, id: "cap_q", label: wireOfQuote },
            { ...ROW, id: "cap_bq", label: wireOfBackslashQuote },
          ],
        };
      }
      return { state: "rejected" };
    });
    const o = sink();
    await runApprovalsWith(
      f.client,
      { verb: "declineAll", label: wireOfQuote, json: false },
      o.s,
      NO_TTY,
      1,
    );
    expect(f.calls.filter(([m]) => m === "approvals.decline")).toEqual([
      ["approvals.decline", { id: "cap_bq" }],
    ]);
  });

  test("a label pasted as printed matches when no declared label equals it", async () => {
    const bs = String.fromCodePoint(92);
    const printed = `bot${bs}u202e`;
    const f = fake((m) => {
      if (m === "approvals.list") return { proposals: [{ ...ROW, id: "cap_p", label: printed }] };
      return { state: "rejected" };
    });
    const o = sink();
    await runApprovalsWith(
      f.client,
      { verb: "declineAll", label: printed, json: false },
      o.s,
      NO_TTY,
      1,
    );
    expect(f.calls.filter(([m]) => m === "approvals.decline")).toEqual([
      ["approvals.decline", { id: "cap_p" }],
    ]);
  });

  test("no match: nothing declined, says so, exit 0", async () => {
    const f = declineFake();
    const o = sink();
    expect(
      await runApprovalsWith(
        f.client,
        { verb: "declineAll", label: "zzz", json: false },
        o.s,
        NO_TTY,
        1,
      ),
    ).toBe(0);
    expect(f.calls.some(([m]) => m === "approvals.decline")).toBe(false);
    expect(o.out.join("")).toContain("No waiting proposal is labelled");
  });

  test("one failed decline does not stop the run; exit 1; --json lists results", async () => {
    let n = 0;
    const f = fake((m) => {
      if (m === "approvals.list") return { proposals: rows };
      if (m === "approvals.decline") {
        n += 1;
        if (n === 1) throw new Error("ERR_CAPTURE_STATE: gone");
        return { state: "rejected" };
      }
      return {};
    });
    const o = sink();
    const code = await runApprovalsWith(
      f.client,
      { verb: "declineAll", label: "a b", json: true },
      o.s,
      NO_TTY,
      1,
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(o.out.join(""));
    expect(parsed.declined).toBe(1);
    expect(parsed.total).toBe(2);
    expect(parsed.results).toHaveLength(2);
  });

  test("a failing list is reported, exit 1", async () => {
    const f = fake((m) => {
      if (m === "approvals.list") throw new Error("ERR_CAPTURE_FORBIDDEN_CLIENT");
      return {};
    });
    const o = sink();
    expect(
      await runApprovalsWith(
        f.client,
        { verb: "declineAll", label: "x", json: false },
        o.s,
        NO_TTY,
        1,
      ),
    ).toBe(1);
  });
});

describe("source pins", () => {
  const src = readFileSync(join(import.meta.dir, "approvals.ts"), "utf8");

  test("imports nothing from llm/ (A4: the flow needs no model)", () => {
    expect(src).not.toMatch(/from ["'][^"']*\/llm\//);
  });

  test("the command connects with the human consent choice and the long budget", () => {
    expect(src).toContain('consent: { kind: "human" }');
    expect(src).toContain("BATCH_RPC_TIMEOUT_MS");
  });

  test("usage text names every form", () => {
    for (const form of ["show <id>", "<id> --decline", "--decline-all-from", "approvals <id>"]) {
      expect(APPROVALS_USAGE).toContain(form);
    }
  });
});

describe("AD3b: no deprecation header or per-row marker", () => {
  test("a reply from an older gateway that still carries them prints neither", async () => {
    const f = fake(() => ({
      deprecation: "Some proposals below were accepted without approval by name (deprecated)",
      proposals: [{ ...ROW, id: "cap_old", legacy: true }],
    }));
    const o = sink();
    await runApprovalsWith(f.client, { verb: "list", json: false }, o.s, TTY, 2_000);
    const text = o.out.join("");
    expect(text).not.toContain("deprecated");
    expect(text).toContain("cap_old");
  });
});
