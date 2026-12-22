import { describe, expect, test } from "bun:test";
import {
  encodeWithinLimit,
  errorResponse,
  IPC_MAX_LINE_BYTES,
  isRequest,
  JsonRpcParseError,
  MAX_ID_BYTES,
  parseJsonRpcLine,
} from "./jsonrpc.ts";

/**
 * `parseJsonRpcLine` is the first thing every IPC line meets, so each refusal must name ITS cause:
 * the session maps a `JsonRpcParseError` straight to a -32700 reply carrying this message, and a
 * client debugging a bad request reads nothing else. `ipc.test.ts` covers the accepting shapes.
 */

function parseErrorOf(line: string): JsonRpcParseError {
  try {
    parseJsonRpcLine(line);
  } catch (e) {
    if (e instanceof JsonRpcParseError) return e;
    throw e;
  }
  throw new Error(`expected ${line} to be refused`);
}

describe("parseJsonRpcLine — refusals", () => {
  test("text that is not JSON is 'Invalid JSON'", () => {
    expect(parseErrorOf("{not json").message).toBe("Invalid JSON");
  });

  for (const line of [
    "null",
    "[]",
    '[{"jsonrpc":"2.0","method":"gateway.ping","id":1}]',
    "42",
    '"x"',
  ]) {
    test(`a payload that is not an object (${line}) is refused as such`, () => {
      const err = parseErrorOf(line);
      expect(err.message).toBe("JSON-RPC payload must be an object");
      expect(err.name).toBe("JsonRpcParseError");
    });
  }

  for (const line of [
    '{"jsonrpc":"2.0","id":1}',
    '{"jsonrpc":"2.0","method":"","id":1}',
    '{"jsonrpc":"2.0","method":7,"id":1}',
  ]) {
    test(`a missing, empty or non-string method is 'Invalid or missing method': ${line}`, () => {
      expect(parseErrorOf(line).message).toBe("Invalid or missing method");
    });
  }

  for (const id of ["{}", "[1]", "true"]) {
    test(`an id that is not a string, number or null (${id}) is 'Invalid id'`, () => {
      const line = `{"jsonrpc":"2.0","method":"gateway.ping","id":${id}}`;
      expect(parseErrorOf(line).message).toBe("Invalid id");
    });
  }

  test("the jsonrpc version is checked before the method", () => {
    expect(parseErrorOf('{"jsonrpc":"1.0"}').message).toBe(
      'Invalid or missing jsonrpc "2.0" field',
    );
  });
});

describe("parseJsonRpcLine — accepted shapes", () => {
  test("a null id is a request, and absent params stay absent", () => {
    const msg = parseJsonRpcLine('{"jsonrpc":"2.0","method":"gateway.ping","id":null}');
    expect(msg).toEqual({ jsonrpc: "2.0", method: "gateway.ping", id: null });
    expect(isRequest(msg)).toBe(true);
    expect("params" in msg).toBe(false);
  });

  test("a notification without params carries no params key", () => {
    const msg = parseJsonRpcLine('{"jsonrpc":"2.0","method":"consent.respond"}');
    expect(msg).toEqual({ jsonrpc: "2.0", method: "consent.respond" });
    expect(isRequest(msg)).toBe(false);
  });

  test("explicit null params are preserved on a request", () => {
    const msg = parseJsonRpcLine('{"jsonrpc":"2.0","method":"m","params":null,"id":"r1"}');
    expect(msg).toEqual({ jsonrpc: "2.0", method: "m", params: null, id: "r1" });
  });
});

describe("errorResponse", () => {
  test("omits data unless given, and carries it verbatim when it is", () => {
    const bare = errorResponse(3, -32601, "Method not found");
    expect(bare).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32601, message: "Method not found" },
    });
    // `toEqual` ignores an undefined-valued key, so the absence is asserted on its own.
    expect("data" in bare.error).toBe(false);
    expect(errorResponse(null, -32602, "bad", { field: "x" })).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32602, message: "bad", data: { field: "x" } },
    });
  });
});

describe("a string id is bounded, so an oversized reply's replacement always fits one frame", () => {
  const line = (id: string) => JSON.stringify({ jsonrpc: "2.0", method: "m", id });
  const encodedBytes = (id: string) => Buffer.byteLength(JSON.stringify(id), "utf8");

  test("an id whose encoding is exactly MAX_ID_BYTES is accepted", () => {
    const id = "a".repeat(MAX_ID_BYTES - 2);
    expect(encodedBytes(id)).toBe(MAX_ID_BYTES);
    expect(parseJsonRpcLine(line(id))).toMatchObject({ id });
  });

  test("one byte more is refused before dispatch", () => {
    const id = "a".repeat(MAX_ID_BYTES - 1);
    expect(() => parseJsonRpcLine(line(id))).toThrow(JsonRpcParseError);
  });

  test("the bound counts the id as encoded: escaped characters take their escaped size", () => {
    const id = "\u0001".repeat(Math.ceil(MAX_ID_BYTES / 6));
    expect(id.length).toBeLessThan(MAX_ID_BYTES);
    expect(() => parseJsonRpcLine(line(id))).toThrow(JsonRpcParseError);
  });

  test("the largest accepted id still gets a replacement error within the frame limit", () => {
    const id = "a".repeat(MAX_ID_BYTES - 2);
    const huge = { jsonrpc: "2.0" as const, id, result: "x".repeat(IPC_MAX_LINE_BYTES) };
    const out = encodeWithinLimit(huge) ?? "";
    expect(Buffer.byteLength(out.trimEnd(), "utf8")).toBeLessThanOrEqual(IPC_MAX_LINE_BYTES);
    expect(JSON.parse(out)).toMatchObject({ id, error: { data: { code: "ERR_REPLY_TOO_LARGE" } } });
  });
});
