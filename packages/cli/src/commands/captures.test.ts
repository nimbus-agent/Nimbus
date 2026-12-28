import { describe, expect, test } from "bun:test";
import { parseCapturesArgs, runCapturesWith } from "./captures.ts";
import { formatCaptureDetail, parseDetail } from "./captures-format.ts";
import { cp, fake, HIDDEN_RE, ROW } from "./testing/captures.test-helpers.ts";

const LRM = cp(0x200e);
const WJ = cp(0x2060);
const TAG_I = cp(0xe0069);
const VS16 = cp(0xfe0f);

/** A fake whose `captures.get` names a native kind, so the action-only TTY guard stays out of it. */
function nativeFake(impl: (m: string, p: unknown) => unknown) {
  return fake((m, p) => (m === "captures.get" ? { kind: "decision", payload: {} } : impl(m, p)));
}

function sink() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, s: { out: (x: string) => out.push(x), err: (x: string) => err.push(x) } };
}

describe("parseCapturesArgs", () => {
  test.each([
    [[], { verb: "list", json: false }],
    [
      ["list", "--state", "revoked", "--kind", "note", "--json"],
      { verb: "list", state: "revoked", kind: "note", json: true },
    ],
    [["--state", "live"], { verb: "list", state: "live", json: false }],
    [["show", "cap_1"], { verb: "show", id: "cap_1", json: false }],
    [["revoke", "cap_1"], { verb: "revoke", id: "cap_1", json: false }],
    [["accept", "cap_1"], { verb: "accept", id: "cap_1", json: false }],
    [["reject", "cap_1", "--json"], { verb: "reject", id: "cap_1", json: true }],
    [["purge", "cap_1"], { verb: "purge", id: "cap_1", json: false }],
    [["list", "--limit", "20"], { verb: "list", limit: 20, json: false }],
  ])("%j", (argv, want) => {
    expect(parseCapturesArgs(argv)).toEqual(want as never);
  });

  test.each([
    [["show"]],
    [["revoke"]],
    [["show", "--json"]],
    [["show", "a", "b"]],
    [["accept"]],
    [["accept", "a", "b"]],
    [["purge"]],
    [["purge", "a", "b"]],
    [["list", "--limit", "0"]],
    [["list", "--limit", "201"]],
    [["list", "--limit", "x"]],
    [["list", "--limit", "1.5"]],
    [["list", "--state"]],
    [["list", "--bogus", "x"]],
  ])("usage error: %j", (argv) => {
    expect(parseCapturesArgs(argv)).toBeUndefined();
  });
});

describe("runCapturesWith", () => {
  test("list prints a table and exits 0; filters are forwarded", async () => {
    const { client, calls } = fake(() => ({ captures: [ROW] }));
    const { out, s } = sink();
    expect(await runCapturesWith(client, { verb: "list", json: false }, s)).toBe(0);
    expect(calls).toEqual([["captures.list", {}]]);
    expect(out.join("")).toContain("cap_1");
    expect(out.join("")).toContain("Why WAL");
    const f = fake(() => ({ captures: [] }));
    await runCapturesWith(
      f.client,
      { verb: "list", state: "live", kind: "note", json: false },
      sink().s,
    );
    expect(f.calls).toEqual([["captures.list", { state: "live", kind: "note" }]]);
  });

  test("Review Focus 1: control characters in agent-supplied strings never reach the terminal", async () => {
    const evil = { ...ROW, title: "x\u001b[2J\u001b]0;pwned\u0007y", clientLabel: "c\u001b[31m" };
    const { client } = fake(() => ({ captures: [evil] }));
    const { out, s } = sink();
    await runCapturesWith(client, { verb: "list", json: false }, s);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting no control char survives.
    expect(out.join("")).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  });

  test("bidi override in a title never reaches the terminal (list and show)", async () => {
    const evil = {
      ...ROW,
      title: `safe${cp(0x202e)}gnp${LRM}.${WJ}exe${TAG_I}${VS16}`,
      clientLabel: `a${cp(0x2066)}b${cp(0x200b)}c`,
    };
    // Self-check: the fixture really carries what HIDDEN_RE matches, so the assertions bite.
    for (const ch of [cp(0x202e), LRM, WJ, TAG_I, VS16]) expect(ch).toMatch(HIDDEN_RE);
    const l = sink();
    await runCapturesWith(
      fake(() => ({ captures: [evil] })).client,
      { verb: "list", json: false },
      l.s,
    );
    expect(l.out.join("")).toContain("safegnp.exe");
    expect(l.out.join("")).not.toMatch(HIDDEN_RE);
    const d = sink();
    const detail = {
      ...evil,
      payload: { body: `x${cp(0x202e)}y${LRM}${WJ}${TAG_I}${VS16}` },
      payloadBytes: 3,
      itemId: null,
      nativeRef: null,
    };
    await runCapturesWith(
      fake(() => detail).client,
      { verb: "show", id: "cap_1", json: false },
      d.s,
    );
    expect(d.out.join("")).not.toMatch(HIDDEN_RE);
  });

  test("revoke prints confirmation; a refusal prints the code and exits 1", async () => {
    const ok = fake(() => ({ id: "cap_1", state: "revoked" }));
    const a = sink();
    expect(
      await runCapturesWith(ok.client, { verb: "revoke", id: "cap_1", json: false }, a.s),
    ).toBe(0);
    expect(a.out.join("")).toContain("Revoked cap_1");
    const bad = fake(() => {
      throw new Error("ERR_CAPTURE_NOT_FOUND: no capture cap_9");
    });
    const b = sink();
    expect(
      await runCapturesWith(bad.client, { verb: "revoke", id: "cap_9", json: false }, b.s),
    ).toBe(1);
    expect(b.err.join("")).toContain("ERR_CAPTURE_NOT_FOUND");
  });

  test("a refusal message is printed with control and bidi characters stripped", async () => {
    // Code points, not literals or escapes: the format hook can rewrite escapes into invisibles.
    const ESC = String.fromCodePoint(0x1b);
    const RLO = String.fromCodePoint(0x202e);
    const bad = fake(() => {
      throw new Error(`ERR_CAPTURE_SUPERSEDED: the term "${ESC}[31mW${RLO}AL"`);
    });
    const b = sink();
    expect(
      await runCapturesWith(bad.client, { verb: "accept", id: "cap_1", json: false }, b.s),
    ).toBe(1);
    const printed = b.err.join("");
    expect(printed).toContain("ERR_CAPTURE_SUPERSEDED");
    expect(printed).not.toContain(ESC);
    expect(printed).not.toContain(RLO);
    expect(printed).toContain('the term "[31mWAL"');
  });

  test("--json prints raw JSON, and an error as {error}", async () => {
    const { client } = fake(() => ({ captures: [ROW] }));
    const { out, s } = sink();
    await runCapturesWith(client, { verb: "list", json: true }, s);
    expect(JSON.parse(out.join(""))).toEqual({ captures: [ROW] });
    const bad = fake(() => {
      throw new Error("ERR_CAPTURE_STATE: x");
    });
    const b = sink();
    expect(await runCapturesWith(bad.client, { verb: "show", id: "cap_1", json: true }, b.s)).toBe(
      1,
    );
    expect(JSON.parse(b.out.join(""))).toEqual({ error: "ERR_CAPTURE_STATE: x" });
  });

  test("json output for show and revoke is raw", async () => {
    const r = sink();
    await runCapturesWith(
      fake(() => ({ id: "cap_1", state: "revoked" })).client,
      { verb: "revoke", id: "cap_1", json: true },
      r.s,
    );
    expect(JSON.parse(r.out.join(""))).toEqual({ id: "cap_1", state: "revoked" });
    const d = sink();
    const detail = { ...ROW, payload: null, payloadBytes: 0, itemId: null, nativeRef: null };
    await runCapturesWith(
      fake(() => detail).client,
      { verb: "show", id: "cap_1", json: true },
      d.s,
    );
    expect(JSON.parse(d.out.join("")).id).toBe("cap_1");
  });

  test("show prints the agent-authored banner and the payload", async () => {
    const { client } = fake(() => ({
      ...ROW,
      decidedAt: 2_000,
      payload: { title: "Why WAL", body: "Because", tags: ["a"] },
      payloadBytes: 9,
      itemId: "nimbus:cap_1",
      nativeRef: null,
    }));
    const { out, s } = sink();
    await runCapturesWith(client, { verb: "show", id: "cap_1", json: false }, s);
    expect(out.join("")).toContain("Agent-authored");
    expect(out.join("")).toContain("Because");
    expect(out.join("")).toContain("Item: nimbus:cap_1");
    expect(out.join("")).toContain("Decided:");
  });

  test("show of a revoked capture (null payload, null label) says the payload was cleared", async () => {
    const { client } = fake(() => ({
      ...ROW,
      clientLabel: null,
      state: "revoked",
      payload: null,
      payloadBytes: 0,
      itemId: null,
      nativeRef: null,
    }));
    const { out, s } = sink();
    await runCapturesWith(client, { verb: "show", id: "cap_1", json: false }, s);
    expect(out.join("")).toContain("payload cleared");
    expect(out.join("")).toContain("an unnamed MCP client");
  });

  test("a malformed response is reported as an error, exit 1", async () => {
    const { client } = fake(() => ({ nope: true }));
    const { err, s } = sink();
    expect(await runCapturesWith(client, { verb: "list", json: false }, s)).toBe(1);
    expect(err.join("")).toContain("malformed");
  });

  test("a non-Error throw is stringified", async () => {
    const client = {
      call: async <T>(): Promise<T> => {
        throw "boom";
      },
    };
    const { err, s } = sink();
    expect(await runCapturesWith(client, { verb: "list", json: false }, s)).toBe(1);
    expect(err.join("")).toContain("boom");
  });
});

describe("accept / reject / limit / native status", () => {
  test.each([
    ["capture:abc", "decision"],
    ["a|b", "link"],
    ["term-1", "glossary term"],
  ])("accept %s prints a %s noun", async (nativeRef, noun) => {
    const f = nativeFake(() => ({ id: "cap_1", state: "accepted", nativeRef }));
    const o = sink();
    expect(await runCapturesWith(f.client, { verb: "accept", id: "cap_1", json: false }, o.s)).toBe(
      0,
    );
    expect(f.calls).toEqual([
      ["captures.get", { id: "cap_1" }],
      ["captures.accept", { id: "cap_1" }],
    ]);
    expect(o.out.join("")).toBe(
      `Accepted cap_1: it now counts as a ${noun} (${nativeRef}) and is labelled agent-authored.
`,
    );
  });

  test("purge says the action is not undone; --json is raw; refusal exits 1", async () => {
    const f = fake(() => ({ id: "cap_1", state: "purged" }));
    const o = sink();
    expect(await runCapturesWith(f.client, { verb: "purge", id: "cap_1", json: false }, o.s)).toBe(
      0,
    );
    expect(f.calls).toEqual([["captures.purge", { id: "cap_1" }]]);
    expect(o.out.join("")).toBe(
      "Purged cap_1: the stored proposal and its input are deleted; the action it ran is not undone.\n",
    );
    const j = sink();
    await runCapturesWith(f.client, { verb: "purge", id: "cap_1", json: true }, j.s);
    expect(JSON.parse(j.out.join(""))).toEqual({ id: "cap_1", state: "purged" });
    const bad = fake(() => {
      throw new Error("capture cap_1 is proposed; reject it with `nimbus captures reject` first");
    });
    const e = sink();
    expect(
      await runCapturesWith(bad.client, { verb: "purge", id: "cap_1", json: false }, e.s),
    ).toBe(1);
    expect(e.err.join("")).toContain("reject it with");
  });

  test("reject prints the retention note; --json is raw; refusal exits 1", async () => {
    const f = fake(() => ({ id: "cap_1", state: "rejected" }));
    const o = sink();
    expect(await runCapturesWith(f.client, { verb: "reject", id: "cap_1", json: false }, o.s)).toBe(
      0,
    );
    expect(f.calls[0]).toEqual(["captures.reject", { id: "cap_1" }]);
    expect(o.out.join("")).toBe(
      "Rejected cap_1. Nothing was written; the record is kept 90 days, then pruned.\n",
    );
    const j = sink();
    await runCapturesWith(f.client, { verb: "reject", id: "cap_1", json: true }, j.s);
    expect(JSON.parse(j.out.join(""))).toEqual({ id: "cap_1", state: "rejected" });
    const aj = sink();
    await runCapturesWith(
      nativeFake(() => ({ id: "cap_1", state: "accepted", nativeRef: "capture:x" })).client,
      { verb: "accept", id: "cap_1", json: true },
      aj.s,
    );
    expect(JSON.parse(aj.out.join("")).state).toBe("accepted");
    const bad = fake(() => {
      throw new Error("ERR_CAPTURE_STATE: not proposed");
    });
    const b = sink();
    expect(
      await runCapturesWith(bad.client, { verb: "accept", id: "cap_1", json: false }, b.s),
    ).toBe(1);
    expect(b.err.join("")).toContain("ERR_CAPTURE_STATE");
  });

  test("list --limit forwards limit", async () => {
    const f = fake(() => ({ captures: [] }));
    await runCapturesWith(f.client, { verb: "list", limit: 20, json: false }, sink().s);
    expect(f.calls[0]).toEqual(["captures.list", { limit: 20 }]);
  });

  const base = {
    ...ROW,
    payload: { a: "b" },
    payloadBytes: 3,
    itemId: "nimbus:cap_1",
    nativeRef: null,
  };
  test.each([
    [
      "superseded",
      "Superseded: a later accepted capture or the owner's own entry now owns this; revoking this capture leaves it in place.",
    ],
    ["absent", "Native row: gone (removed since it was accepted)."],
    ["owned", "Native row: present and owned by this capture."],
  ] as const)("formatCaptureDetail nativeStatus %s", (ns, line) => {
    expect(formatCaptureDetail({ ...parseDetail({ ...base, nativeStatus: ns }) })).toContain(line);
  });

  test("null / unknown nativeStatus prints nothing extra", () => {
    expect(parseDetail({ ...base, nativeStatus: "weird" }).nativeStatus).toBeNull();
    expect(parseDetail(base).nativeStatus).toBeNull();
    const t = formatCaptureDetail(parseDetail({ ...base, nativeStatus: null }));
    expect(t).not.toContain("Native row");
    expect(t).not.toContain("Superseded");
  });
});

describe("accept with a malformed result", () => {
  test.each([
    [null],
    [{}],
    [{ nativeRef: 5 }],
    [{ state: "accepted", nativeRef: "" }],
    [{ state: "proposed", nativeRef: "capture:x" }],
  ])("%j is refused with exit 1", async (raw) => {
    const o = sink();
    expect(
      await runCapturesWith(
        nativeFake(() => raw).client,
        { verb: "accept", id: "c", json: false },
        o.s,
      ),
    ).toBe(1);
    expect(o.out.join("")).not.toContain("Accepted");
    expect(o.err.join("")).toContain("malformed");
  });

  test("--json prints {error} for a malformed result", async () => {
    const o = sink();
    expect(
      await runCapturesWith(
        nativeFake(() => ({})).client,
        { verb: "accept", id: "c", json: true },
        o.s,
      ),
    ).toBe(1);
    expect(JSON.parse(o.out.join("")).error).toContain("malformed");
  });
});
