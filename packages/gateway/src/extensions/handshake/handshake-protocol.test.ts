import { describe, expect, test } from "bun:test";
import {
  decideHello,
  gatewayHelloBytes,
  HANDSHAKE_TIMEOUT_MS,
  type HandshakeRefusal,
  HELD_STDIN_MAX_BYTES,
  HELLO_LINE_MAX_BYTES,
  scanHelloLine,
} from "./handshake-protocol.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (...parts: (string | number[])[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === "string" ? [...enc.encode(p)] : p)));
const HELLO = (v: string) => `{"nimbus":"hello","contractVersions":${v}}`;

describe("constants", () => {
  test("pinned values", () => {
    expect(HANDSHAKE_TIMEOUT_MS).toBe(30_000);
    expect(HELLO_LINE_MAX_BYTES).toBe(1_048_576);
    expect(HELD_STDIN_MAX_BYTES).toBe(1_048_576);
  });
});

describe("gatewayHelloBytes", () => {
  test("is the canonical hello plus LF", () => {
    expect(dec.decode(gatewayHelloBytes(["1"]))).toBe(
      '{"nimbus":"hello","contractVersions":["1"]}\n',
    );
  });
});

describe("scanHelloLine", () => {
  test("hello plus a complete frame leaves the frame untouched", () => {
    const frame = '{"jsonrpc":"2.0"}\n';
    const r = scanHelloLine(bytes(HELLO('["1"]'), "\n", frame));
    expect(r.kind).toBe("line");
    if (r.kind === "line") {
      expect(r.line).toBe(HELLO('["1"]'));
      expect(r.rest).toEqual(enc.encode(frame));
    }
  });

  test("hello plus a partial frame leaves the partial bytes", () => {
    const r = scanHelloLine(bytes(HELLO('["1"]'), "\n", '{"jsonrpc'));
    if (r.kind !== "line") throw new Error("expected line");
    expect(r.rest).toEqual(enc.encode('{"jsonrpc'));
  });

  test("a split multi-byte character is not decoded or dropped", () => {
    const r = scanHelloLine(bytes(HELLO('["1"]'), "\n", "{", [0xc3]));
    if (r.kind !== "line") throw new Error("expected line");
    expect(r.rest[r.rest.length - 1]).toBe(0xc3);
    expect(r.rest.length).toBe(2);
  });

  test("a trailing CR after the next frame is kept", () => {
    const r = scanHelloLine(bytes(HELLO('["1"]'), "\n", "{}\r"));
    if (r.kind !== "line") throw new Error("expected line");
    expect(r.rest[r.rest.length - 1]).toBe(0x0d);
  });

  test("rest is a copy, not a view of the input", () => {
    const input = bytes("hello\n", "abc");
    const r = scanHelloLine(input);
    if (r.kind !== "line") throw new Error("expected line");
    input[input.length - 1] = 0x7a;
    expect(dec.decode(r.rest)).toBe("abc");
  });

  test("CRLF line ending strips exactly one CR", () => {
    const r = scanHelloLine(bytes("hello\r\n"));
    expect(r).toEqual({ kind: "line", line: "hello", rest: new Uint8Array(0) });
    const r2 = scanHelloLine(bytes("hello\r\r\n"));
    if (r2.kind !== "line") throw new Error("expected line");
    expect(r2.line).toBe("hello\r");
  });

  test("a hello split before its LF needs more", () => {
    expect(scanHelloLine(bytes(HELLO('["1"]')))).toEqual({ kind: "need-more" });
    expect(scanHelloLine(new Uint8Array(0))).toEqual({ kind: "need-more" });
  });

  test("leading empty lines are skipped", () => {
    const r = scanHelloLine(bytes("\n\r\n\nhello\n"));
    if (r.kind !== "line") throw new Error("expected line");
    expect(r.line).toBe("hello");
    expect(scanHelloLine(bytes("\n\n"))).toEqual({ kind: "need-more" });
  });

  test("over-cap line is too-long with or without its LF", () => {
    const big = new Uint8Array(HELLO_LINE_MAX_BYTES + 1).fill(0x61);
    expect(scanHelloLine(big)).toEqual({ kind: "too-long" });
    const withLf = new Uint8Array(big.length + 1).fill(0x61);
    withLf[big.length] = 0x0a;
    expect(scanHelloLine(withLf)).toEqual({ kind: "too-long" });
  });

  test("a line of exactly the cap is accepted", () => {
    const exact = new Uint8Array(HELLO_LINE_MAX_BYTES + 1).fill(0x61);
    exact[HELLO_LINE_MAX_BYTES] = 0x0a;
    expect(scanHelloLine(exact).kind).toBe("line");
    expect(scanHelloLine(exact.subarray(0, HELLO_LINE_MAX_BYTES)).kind).toBe("need-more");
  });

  test("a leading BOM is skipped, with or without a blank line", () => {
    const bom = [0xef, 0xbb, 0xbf];
    for (const input of [bytes(bom, "\n", "hello\n"), bytes(bom, "hello\n")]) {
      const r = scanHelloLine(input);
      if (r.kind !== "line") throw new Error("expected line");
      expect(r.line).toBe("hello");
    }
    expect(scanHelloLine(bytes([0xef, 0xbb]))).toEqual({ kind: "need-more" });
    expect(scanHelloLine(bytes([0xef, 0xbb, 0xbf]))).toEqual({ kind: "need-more" });
  });

  test("a BOM that is not at the start is not skipped", () => {
    const r = scanHelloLine(bytes("\n", [0xef, 0xbb, 0xbf], "hello\n"));
    if (r.kind !== "line") throw new Error("expected line");
    expect(r.line).toBe("\uFEFFhello");
  });

  test("the BOM does not count toward the cap", () => {
    const body = [...new Uint8Array(HELLO_LINE_MAX_BYTES).fill(0x61)];
    expect(scanHelloLine(bytes([0xef, 0xbb, 0xbf], body, "\n")).kind).toBe("line");
  });

  test("the cap excludes a trailing CR", () => {
    const at = [...new Uint8Array(HELLO_LINE_MAX_BYTES).fill(0x61)];
    expect(scanHelloLine(bytes(at, "\r\n")).kind).toBe("line");
    expect(scanHelloLine(bytes(at, "a\r\n"))).toEqual({ kind: "too-long" });
    expect(scanHelloLine(bytes(at, "\r"))).toEqual({ kind: "need-more" });
    expect(scanHelloLine(bytes(at, "a\r"))).toEqual({ kind: "too-long" });
  });

  test("refuses a banner line before the hello", () => {
    const r = scanHelloLine(bytes("Welcome v2\n", HELLO('["1"]'), "\n"));
    if (r.kind !== "line") throw new Error("expected line");
    expect(r.line).toBe("Welcome v2");
    expect(decideHello(r.line, ["1"], ["1"])).toEqual({ ok: false, reason: "not-json" });
  });
});

describe("decideHello", () => {
  const refusal = (line: string) => decideHello(line, ["1"], ["1"]);
  test.each<[HandshakeRefusal, string]>([
    ["not-json", "nope"],
    ["not-object", "[1]"],
    ["wrong-message", '{"nimbus":"other","contractVersions":["1"]}'],
    ["missing-versions", '{"nimbus":"hello"}'],
    ["empty-versions", HELLO("[]")],
    ["invalid-version", HELLO('["v1"]')],
    ["duplicate-version", HELLO('["1","1"]')],
  ])("%s", (reason, line) => {
    expect(refusal(line)).toEqual({ ok: false, reason });
  });

  test("matching declaration is accepted", () => {
    expect(decideHello(HELLO('["1"]'), ["1"], ["1"])).toEqual({ ok: true, version: "1" });
  });
  test("superset hello is a declaration mismatch", () => {
    expect(decideHello(HELLO('["1","2"]'), ["1"], ["1"])).toEqual({
      ok: false,
      reason: "declaration-mismatch",
    });
  });
  test("no common version", () => {
    expect(decideHello(HELLO('["2"]'), ["2"], ["1"])).toEqual({
      ok: false,
      reason: "no-common-version",
    });
  });
  test("declaration mismatch takes precedence over no-common-version", () => {
    expect(decideHello(HELLO('["2"]'), ["1"], ["1"])).toEqual({
      ok: false,
      reason: "declaration-mismatch",
    });
  });
  test("unknown members are accepted", () => {
    expect(decideHello('{"nimbus":"hello","contractVersions":["1"],"x":1}', ["1"], ["1"])).toEqual({
      ok: true,
      version: "1",
    });
  });
  test("a malformed declared set never matches", () => {
    expect(decideHello(HELLO('["1"]'), ["x"], ["1"])).toEqual({
      ok: false,
      reason: "declaration-mismatch",
    });
  });
});
