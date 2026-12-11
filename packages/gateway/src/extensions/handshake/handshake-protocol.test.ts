import { describe, expect, test } from "bun:test";
import {
  decideHello,
  gatewayHelloBytes,
  HANDSHAKE_TIMEOUT_MS,
  type HandshakeRefusal,
  HELD_STDIN_MAX_BYTES,
  HELLO_LINE_MAX_BYTES,
  HelloScanner,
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
    expect(r.rest).toHaveLength(2);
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

describe("HelloScanner (incremental, the whole pre-hello stream capped)", () => {
  const CAP = HELLO_LINE_MAX_BYTES;
  const lfs = (n: number) => new Uint8Array(n).fill(0x0a);
  const as = (n: number) => new Uint8Array(n).fill(0x61);

  test("an all-LF stream past the cap is refused, not read forever", () => {
    const s = new HelloScanner();
    for (let i = 0; i < CAP / 4096; i++) expect(s.push(lfs(4096))).toEqual({ kind: "need-more" });
    expect(s.retainedBytes).toBe(0);
    expect(s.push(lfs(1))).toEqual({ kind: "too-long" });
  });

  test("CRLF empty lines count both bytes", () => {
    const crlf = new Uint8Array(CAP + 2);
    for (let i = 0; i < crlf.length; i += 2) crlf.set([0x0d, 0x0a], i);
    expect(scanHelloLine(crlf)).toEqual({ kind: "too-long" });
    expect(scanHelloLine(crlf.subarray(0, CAP))).toEqual({ kind: "need-more" });
  });

  test("leading empty lines and the hello share the cap, exact boundary", () => {
    const blank = 1000;
    expect(scanHelloLine(bytes([...lfs(blank)], [...as(CAP - blank)], "\r\n")).kind).toBe("line");
    const over = bytes([...lfs(blank)], [...as(CAP - blank + 1)], "\n");
    expect(scanHelloLine(over)).toEqual({ kind: "too-long" });
    // The same boundary, refused before the line's LF arrives.
    const s = new HelloScanner();
    expect(s.push(lfs(blank))).toEqual({ kind: "need-more" });
    expect(s.push(as(CAP - blank))).toEqual({ kind: "need-more" });
    expect(s.push(bytes("a"))).toEqual({ kind: "too-long" });
  });

  test("many one-byte chunks: each byte copied once, plus one join", () => {
    const line = bytes(HELLO('["1"]'));
    const s = new HelloScanner();
    for (const b of lfs(500)) expect(s.push(Uint8Array.of(b)).kind).toBe("need-more");
    for (const b of line) expect(s.push(Uint8Array.of(b)).kind).toBe("need-more");
    expect(s.retainedBytes).toBe(line.length);
    const r = s.push(bytes("\n{}"));
    if (r.kind !== "line") throw new Error("expected line");
    expect(r.line).toBe(HELLO('["1"]'));
    expect(dec.decode(r.rest)).toBe("{}");
    expect(s.copiedBytes).toBe(2 * line.length);
  });

  test("retained bytes never exceed the cap while a line is pending", () => {
    const s = new HelloScanner();
    const piece = as(65_536);
    let scan = s.push(piece);
    while (scan.kind === "need-more") {
      expect(s.retainedBytes).toBeLessThanOrEqual(CAP);
      scan = s.push(piece);
    }
    expect(scan).toEqual({ kind: "too-long" });
  });

  test("a BOM split across chunks is still skipped, and a broken one is data", () => {
    const s = new HelloScanner();
    expect(s.push(bytes([0xef]))).toEqual({ kind: "need-more" });
    expect(s.push(bytes([0xbb]))).toEqual({ kind: "need-more" });
    const r = s.push(bytes([0xbf], "hello\n"));
    if (r.kind !== "line") throw new Error("expected line");
    expect(r.line).toBe("hello");

    const broken = new HelloScanner();
    expect(broken.push(bytes([0xef, 0xbb]))).toEqual({ kind: "need-more" });
    const b = broken.push(bytes("x\n"));
    if (b.kind !== "line") throw new Error("expected line");
    expect(b.line).toBe("�x");
  });

  test("a CR at a chunk end is settled by the next chunk", () => {
    const blank = new HelloScanner();
    expect(blank.push(bytes("\r"))).toEqual({ kind: "need-more" });
    const r = blank.push(bytes("\nhello\n"));
    if (r.kind !== "line") throw new Error("expected line");
    expect(r.line).toBe("hello");

    const data = new HelloScanner();
    expect(data.push(bytes("\r"))).toEqual({ kind: "need-more" });
    const d = data.push(bytes("x\n"));
    if (d.kind !== "line") throw new Error("expected line");
    expect(d.line).toBe("\rx");

    const terminator = new HelloScanner();
    expect(terminator.push(bytes("hello\r"))).toEqual({ kind: "need-more" });
    const t = terminator.push(bytes("\n"));
    if (t.kind !== "line") throw new Error("expected line");
    expect(t.line).toBe("hello");
  });

  test("a push after a final result throws", () => {
    const s = new HelloScanner();
    s.push(bytes("hello\n"));
    expect(() => s.push(bytes("x"))).toThrow("push after a final result");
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
