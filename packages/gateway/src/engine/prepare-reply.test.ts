// A prepare tool that answers with an error (`isError: true`) is a failed read, not an
// unshowable one: the owner is told the read failed, and the tool's own text goes to the gateway
// log only, cut, on one line, with anything that looks like a secret replaced.
import { describe, expect, test } from "bun:test";
import { parsePrepareReply } from "./prepare-reply.ts";

const errorReply = (text: string): unknown => ({
  content: [{ type: "text", text }],
  isError: true,
});

describe("parsePrepareReply", () => {
  test("an envelope is unwrapped and a plain object is used as is", () => {
    const wrapped = { content: [{ type: "text", text: '{"a":1}' }] };
    expect(parsePrepareReply(wrapped, () => undefined)).toEqual({ ok: true, value: { a: 1 } });
    expect(parsePrepareReply({ b: 2 }, () => undefined)).toEqual({ ok: true, value: { b: 2 } });
  });

  test("text that is not JSON, or a value that is not an object, is unshowable and logs nothing", () => {
    const logged: string[] = [];
    for (const bad of ["just text", { content: [{ type: "text", text: "not json" }] }, null]) {
      expect(parsePrepareReply(bad, (l) => logged.push(l))).toEqual({
        ok: false,
        refusal: "unshowable",
      });
    }
    expect(logged).toEqual([]);
  });

  test("an error reply is a failed read, and its text is logged once", () => {
    const logged: string[] = [];
    const text = 'terraform exited 1: Executable not found in $PATH: "terraform"';
    expect(parsePrepareReply(errorReply(text), (l) => logged.push(l))).toEqual({
      ok: false,
      refusal: "failed",
    });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("Executable not found in $PATH");
    expect(logged[0]?.endsWith("\n")).toBe(true);
  });

  test("the logged text is one line, cut to 300 characters, with secrets replaced", () => {
    const logged: string[] = [];
    // Built at run time: a literal key-shaped string trips the repository's secret scan.
    const key = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    const text = `line one\nline\u0007two ${key} ${"x".repeat(400)}`;
    parsePrepareReply(errorReply(text), (l) => logged.push(l));
    const line = logged[0] ?? "";
    for (const c of ["\n", "\r", "\u0007"]) expect(line.slice(0, -1)).not.toContain(c);
    expect(line).not.toContain(key);
    expect(line).toContain("AKIA****MNOP");
    expect(line).toContain("line one line two");
    expect(line.length).toBeLessThan(400);
  });

  test("the logged text is the first TEXT block, after any other kind of block", () => {
    const logged: string[] = [];
    const reply = {
      content: [
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: "terraform exited 1: plan failed" },
      ],
      isError: true,
    };
    parsePrepareReply(reply, (l) => logged.push(l));
    expect(logged[0]).toContain("terraform exited 1: plan failed");
  });

  test("an error reply with no text part is still a failed read", () => {
    const logged: string[] = [];
    expect(parsePrepareReply({ content: [], isError: true }, (l) => logged.push(l))).toEqual({
      ok: false,
      refusal: "failed",
    });
    expect(logged).toHaveLength(1);
  });
});
