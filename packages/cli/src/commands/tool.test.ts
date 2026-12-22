import { describe, expect, test } from "bun:test";
import { exitCodeForInvoke, exitCodeForTool, parseToolArgs, TOOL_EXIT_CODES } from "./tool.ts";

describe("parseToolArgs", () => {
  test("create requires at least one --host", () => {
    expect(() => parseToolArgs(["create", "--description", "d"])).toThrow(/--host/);
  });

  test("create parses repeated --host flags", () => {
    const a = parseToolArgs([
      "create",
      "--description",
      "d",
      "--host",
      "a.example.com",
      "--host",
      "b.example.com",
    ]);
    expect(a).toMatchObject({ sub: "create", hosts: ["a.example.com", "b.example.com"] });
  });

  test("create parses repeatable --credential bindings", () => {
    const a = parseToolArgs([
      "create",
      "--description",
      "d",
      "--host",
      "a.example.com",
      "--credential",
      "a.example.com=tok",
    ]);
    expect(a).toMatchObject({ credentials: [{ host: "a.example.com", token: "tok" }] });
  });

  test("a --credential for a host not in --host is refused", () => {
    expect(() =>
      parseToolArgs([
        "create",
        "--description",
        "d",
        "--host",
        "a.example.com",
        "--credential",
        "b.example.com=tok",
      ]),
    ).toThrow(/not in --host/);
  });

  test("a --credential whose host differs only in CASE is accepted — the gateway lowercases", () => {
    // `normalizeHost` (gateway) lowercases, so these are ONE host there. Refusing them here was a
    // pure over-refusal: the owner is told their two flags disagree when the gateway would treat
    // them as identical. The raw spelling is preserved on the wire — the gateway normalises.
    const parsed = parseToolArgs([
      "create",
      "--description",
      "d",
      "--host",
      "a.example.com",
      "--credential",
      "A.Example.COM=tok",
    ]);
    expect(parsed).toMatchObject({ credentials: [{ host: "A.Example.COM", token: "tok" }] });
  });

  test("a --credential carrying a scheme is still refused here, and the message names both spellings", () => {
    // Stated over-refusal: `packages/cli` may not import gateway source, so the CLI deliberately
    // does NOT reimplement the rest of `normalizeHost` (scheme/port stripping) — one boundary, one
    // copy. The gateway would accept this pair; the CLI asks the owner to spell them the same way.
    expect(
      () =>
        parseToolArgs([
          "create",
          "--description",
          "d",
          "--host",
          "a.example.com",
          "--credential",
          "https://a.example.com/v1=tok",
        ]),
      // A plain string, not a regex: `toThrow` already does substring matching, and an unanchored
      // URL-shaped regex trips CodeQL's `js/regex/missing-regexp-anchor` — correctly in general,
      // since such a pattern would match arbitrary hosts either side if it were ever used to
      // VALIDATE a URL rather than to assert on an error message.
    ).toThrow("https://a.example.com/v1");
  });

  test("credential set requires a tool id, a host and exactly one scheme", () => {
    expect(() => parseToolArgs(["credential", "set", "tg_a", "a.example.com"])).toThrow(
      /--bearer|--header/,
    );
    expect(() =>
      parseToolArgs([
        "credential",
        "set",
        "tg_a",
        "a.example.com",
        "--bearer",
        "t",
        "--header",
        "X",
        "v",
      ]),
    ).toThrow(/exactly one/);
  });

  test("revoke requires a tool id", () => {
    expect(() => parseToolArgs(["revoke"])).toThrow(/tool id/);
  });

  test("save requires a tool id", () => {
    expect(() => parseToolArgs(["save"])).toThrow(/tool id/);
  });

  test("save parses a tool id", () => {
    expect(parseToolArgs(["save", "tg_a"])).toEqual({ sub: "save", toolId: "tg_a" });
  });

  test("save with a flag where the tool id belongs is refused, not read as an id", () => {
    expect(() => parseToolArgs(["save", "--force"])).toThrow(/tool id is required/);
  });

  test("parses run with input and json", () => {
    expect(parseToolArgs(["run", "t1", "--input", '{"q":"x"}', "--json"])).toEqual({
      sub: "run",
      toolId: "t1",
      input: { q: "x" },
      json: true,
    });
  });

  test("run without --input defaults to an empty object", () => {
    expect(parseToolArgs(["run", "t1"])).toMatchObject({ sub: "run", input: {} });
  });

  test("invalid --input JSON is a usage error and never reaches the gateway", () => {
    expect(() => parseToolArgs(["run", "t1", "--input", "{nope"])).toThrow(/must be valid JSON/);
  });

  test("--input that is not an object is a usage error", () => {
    expect(() => parseToolArgs(["run", "t1", "--input", "[1,2]"])).toThrow(/must be a JSON object/);
  });

  test("run with no tool id is a usage error", () => {
    expect(() => parseToolArgs(["run"])).toThrow(/Usage/);
  });

  test("run with a flag where the tool id belongs is refused, not read as an id", () => {
    expect(() => parseToolArgs(["run", "--json"])).toThrow(/tool id is required/);
  });

  test("run rejects an unknown flag", () => {
    expect(() => parseToolArgs(["run", "t1", "--verbose"])).toThrow(/Unknown flag/);
  });

  test("an unknown subcommand is refused, not defaulted", () => {
    expect(() => parseToolArgs(["frobnicate"])).toThrow(/Usage/);
  });

  // Additional coverage beyond the brief's own test block.

  test("create keeps a token containing '=' intact (base64 padding)", () => {
    // Splitting on every "=" rather than the first would truncate a real base64 token.
    const a = parseToolArgs([
      "create",
      "--description",
      "d",
      "--host",
      "a.example.com",
      "--credential",
      "a.example.com=abc==",
    ]);
    expect(a).toMatchObject({ credentials: [{ host: "a.example.com", token: "abc==" }] });
  });

  test("create requires --description", () => {
    expect(() => parseToolArgs(["create", "--host", "a.example.com"])).toThrow(/--description/);
  });

  test("an unknown flag on create throws rather than being ignored", () => {
    expect(() =>
      parseToolArgs(["create", "--description", "d", "--host", "a.example.com", "--allow-net"]),
    ).toThrow(/Unknown flag/);
  });

  test("list parses --json", () => {
    expect(parseToolArgs(["list", "--json"])).toEqual({ sub: "list", json: true });
    expect(parseToolArgs(["list"])).toEqual({ sub: "list", json: false });
  });

  test("credential set parses a bearer scheme", () => {
    const a = parseToolArgs(["credential", "set", "tg_a", "a.example.com", "--bearer", "tok"]);
    expect(a).toEqual({
      sub: "credential-set",
      toolId: "tg_a",
      host: "a.example.com",
      scheme: { type: "bearer", token: "tok" },
    });
  });

  test("credential set parses a header scheme", () => {
    const a = parseToolArgs([
      "credential",
      "set",
      "tg_a",
      "a.example.com",
      "--header",
      "X-Api-Key",
      "secret",
    ]);
    expect(a).toEqual({
      sub: "credential-set",
      toolId: "tg_a",
      host: "a.example.com",
      scheme: { type: "header", headerName: "X-Api-Key", value: "secret" },
    });
  });

  test("credential set parses a basic scheme", () => {
    const a = parseToolArgs([
      "credential",
      "set",
      "tg_a",
      "a.example.com",
      "--basic",
      "user",
      "pass",
    ]);
    expect(a).toEqual({
      sub: "credential-set",
      toolId: "tg_a",
      host: "a.example.com",
      scheme: { type: "basic", username: "user", password: "pass" },
    });
  });

  test("credential set with an unknown subcommand under 'credential' is refused", () => {
    expect(() => parseToolArgs(["credential", "delete", "tg_a"])).toThrow(/Usage/);
  });

  test("empty argv is refused, not defaulted", () => {
    expect(() => parseToolArgs([])).toThrow(/Usage/);
  });
});

describe("TOOL_EXIT_CODES", () => {
  test("a denial is 1 and a refusal is 2, never the shell's 126/127", () => {
    expect(TOOL_EXIT_CODES.denied).toBe(1);
    expect(TOOL_EXIT_CODES.refused).toBe(2);
  });
});

describe("exitCodeForTool", () => {
  test("registered maps to 0, denied and refused map to the reserved band", () => {
    expect(exitCodeForTool({ status: "registered", toolId: "tg_a" })).toBe(0);
    expect(exitCodeForTool({ status: "denied" })).toBe(TOOL_EXIT_CODES.denied);
    expect(exitCodeForTool({ status: "refused", code: "ERR_TOOLGEN_DISABLED" })).toBe(
      TOOL_EXIT_CODES.refused,
    );
  });

  test("an unrecognised status maps to refused, never 0", () => {
    expect(exitCodeForTool({ status: "something-new" })).toBe(TOOL_EXIT_CODES.refused);
  });
});

describe("exitCodeForInvoke", () => {
  test("exit code 0 on executed, 1 on failed, 2 on refused", () => {
    expect(
      exitCodeForInvoke({ status: "executed", toolId: "t1", result: "ok", durationMs: 1 }),
    ).toBe(0);
    expect(
      exitCodeForInvoke({ status: "failed", toolId: "t1", error: "boom", durationMs: 1 }),
    ).toBe(1);
    expect(
      exitCodeForInvoke({ status: "refused", toolId: "t1", code: "ERR_TOOLGEN_NOT_SAVED" }),
    ).toBe(TOOL_EXIT_CODES.refused);
  });

  test("an unrecognised status maps to refused, never 0", () => {
    expect(exitCodeForInvoke({ status: "something-new" })).toBe(TOOL_EXIT_CODES.refused);
  });
});
describe("parseToolArgs -- a flag whose value is missing is refused, never defaulted", () => {
  // A trailing flag with no value is the classic shell typo (`--host` then a newline). Defaulting
  // it to the empty string would approve a tool for a host list the owner did not type.
  test.each([
    ["--description at the end of argv", ["create", "--host", "a.example.com", "--description"]],
    ["--host at the end of argv", ["create", "--description", "d", "--host"]],
    ["--credential at the end of argv", ["create", "--description", "d", "--credential"]],
  ])("%s throws", (_label, argv) => {
    expect(() => parseToolArgs(argv)).toThrow(/requires a value/);
  });

  test.each([
    ["--bearer with no token", ["credential", "set", "tg_a", "h.example.com", "--bearer"]],
    ["--header with no value", ["credential", "set", "tg_a", "h.example.com", "--header", "X-A"]],
    ["--basic with no password", ["credential", "set", "tg_a", "h.example.com", "--basic", "u"]],
  ])("credential set: %s throws", (_label, argv) => {
    expect(() => parseToolArgs(argv)).toThrow(/requires a value/);
  });
});

describe("parseToolArgs -- malformed --credential is refused rather than half-read", () => {
  test.each([
    ["no '=' at all", "api.example.com"],
    ["a leading '=' (empty host)", "=token"],
  ])("%s is refused", (_label, raw) => {
    expect(() =>
      parseToolArgs([
        "create",
        "--description",
        "d",
        "--host",
        "api.example.com",
        "--credential",
        raw,
      ]),
    ).toThrow(/must be <host>=<token>/);
  });
});

describe("parseToolArgs -- the remaining refusal arms", () => {
  test("an unknown flag on list throws rather than being ignored", () => {
    expect(() => parseToolArgs(["list", "--verbose"])).toThrow(/Unknown flag/);
  });

  test("an unknown flag on credential set throws", () => {
    expect(() =>
      parseToolArgs(["credential", "set", "tg_a", "h.example.com", "--bearer", "t", "--force"]),
    ).toThrow(/Unknown flag/);
  });

  test("credential set with a tool id but no host names the missing host, not the tool id", () => {
    expect(() => parseToolArgs(["credential", "set", "tg_a", "--bearer", "t"])).toThrow(
      /a host is required/,
    );
  });

  test("credential set with neither a tool id nor a host names the tool id first", () => {
    expect(() => parseToolArgs(["credential", "set", "--bearer", "t"])).toThrow(
      /a tool id is required/,
    );
  });

  test("extra positionals past <tool-id> <host> are ignored rather than shifting the meaning", () => {
    // `positional[0]`/`[1]` are read by index, so a stray third word must not become the host.
    const parsed = parseToolArgs([
      "credential",
      "set",
      "tg_a",
      "h.example.com",
      "stray",
      "--bearer",
      "t",
    ]);
    expect(parsed).toMatchObject({ sub: "credential-set", toolId: "tg_a", host: "h.example.com" });
  });

  test("'nimbus tool credential' with no action at all is refused, not treated as 'set'", () => {
    expect(() => parseToolArgs(["credential"])).toThrow(/Unknown "nimbus tool credential"/);
  });

  test("revoke with a flag where the tool id belongs is refused, not read as an id", () => {
    expect(() => parseToolArgs(["revoke", "--all"])).toThrow(/a tool id is required/);
  });
});
