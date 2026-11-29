import { describe, expect, test } from "bun:test";
import { consentDetailsLines } from "./consent-details.ts";

const text = (p: Record<string, unknown>): string => consentDetailsLines(p).join("\n");

describe("consentDetailsLines", () => {
  test("an epoch-millisecond timestamp is shown as an ISO date (egress.prune)", () => {
    expect(text({ beforeTs: 1_480_600_846_409 })).toBe(
      "Details:\n  beforeTs: 2016-12-01T14:00:46.409Z",
    );
  });

  test("a number that is not named like a timestamp stays a number", () => {
    expect(text({ wallClockMs: 1_480_600_846_409, count: 3 })).toBe(
      "Details:\n  wallClockMs: 1480600846409\n  count: 3",
    );
  });

  test("scalars, nested objects and arrays each carry every fact, one per line", () => {
    expect(
      text({
        id: "com.nimbus.readwise",
        verified: null,
        ok: false,
        publisher: { id: "nimbus", badge: "Unverified publisher" },
        hosts: ["a.example", "b.example"],
        none: [],
        nothing: {},
        rows: [{ n: 1 }, { n: 2 }],
      }),
    ).toBe(
      [
        "Details:",
        "  id: com.nimbus.readwise",
        "  verified: null",
        "  ok: false",
        "  publisher:",
        "    id: nimbus",
        "    badge: Unverified publisher",
        '  hosts: ["a.example", "b.example"]',
        "  none: []",
        "  nothing: {}",
        "  rows:",
        "    item 1:",
        "      n: 1",
        "    item 2:",
        "      n: 2",
      ].join("\n"),
    );
  });

  test("a value cannot forge a line, move the cursor or reorder text", () => {
    const out = text({
      note: "x\nType: forged",
      esc: "a\u001b[2Jb",
      bidi: "a\u202eb",
      "bad\nkey": "v",
    });
    expect(out.split("\n")).toHaveLength(5);
    expect(out).not.toContain("\u001b");
    expect(out).not.toContain("\u202e");
    expect(out).toContain('note: "x\\nType: forged"');
    expect(out).toContain('"bad\\nkey": v');
  });

  test("an empty string is shown, not dropped", () => {
    expect(text({ s: "" })).toBe('Details:\n  s: ""');
  });

  test("a structure deeper than the limit is quoted JSON, never dropped", () => {
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } };
    expect(text(deep)).toContain(String.raw`{\"h\":1}`);
  });

  test("a list element holding a comma cannot read like two elements", () => {
    expect(text({ args: ["a, b"] })).not.toBe(text({ args: ["a", "b"] }));
    expect(text({ args: ["a, b"] })).toBe('Details:\n  args: ["a, b"]');
  });
});

describe("consentDetailsLines — two different payloads never render alike", () => {
  test("a string that reads as another type is quoted, so it differs from the real value", () => {
    for (const [str, real] of [
      ["false", false],
      ["true", true],
      ["null", null],
      ["1", 1],
      ["1.5", 1.5],
      ["0x10", 16],
      ["2016-12-01T14:00:46.409Z", 1_480_600_846_409],
    ] as const) {
      expect(text({ a: str })).not.toBe(text({ a: real }));
    }
    expect(text({ a: "false" })).toBe('Details:\n  a: "false"');
    expect(text({ a: "[1]" })).not.toBe(text({ a: [1] }));
    expect(text({ a: "{}" })).not.toBe(text({ a: {} }));
    expect(text({ a: "[]" })).not.toBe(text({ a: [] }));
  });

  test("plain words and hosts stay bare, so the common prompt stays readable", () => {
    expect(text({ id: "nimbus", host: "api.example.com", v: "1.2.3-beta" })).toBe(
      "Details:\n  id: nimbus\n  host: api.example.com\n  v: 1.2.3-beta",
    );
  });

  test("a scalar array is bracketed, so [1] differs from 1", () => {
    expect(text({ a: [1] })).not.toBe(text({ a: 1 }));
    expect(text({ a: [1] })).toBe("Details:\n  a: [1]");
    expect(text({ a: [1, "x", null, true] })).toBe('Details:\n  a: [1, "x", null, true]');
    expect(text({ a: ["x"] })).not.toBe(text({ a: "x" }));
  });

  test("leading or trailing whitespace is not invisible", () => {
    expect(text({ a: " x" })).not.toBe(text({ a: "x" }));
  });
});

describe("formatConsentPrompt — which actions keep the verbatim JSON Details line", () => {
  test("a user-MCP server registration keeps the exact JSON of the command it will spawn", async () => {
    const { formatConsentPrompt } = await import("../executor.ts");
    const payload = { serviceId: "mcp_x", command: "/usr/bin/node", args: ["a, b"] };
    const out = formatConsentPrompt({ type: "connector.addMcp", payload });
    expect(out).toContain(`Details: ${JSON.stringify(payload)}`);
  });

  test("egress.prune shows its cutoff as a date, not an epoch", async () => {
    const { formatConsentPrompt } = await import("../executor.ts");
    const out = formatConsentPrompt({
      type: "egress.prune",
      payload: { beforeTs: 1_480_600_846_409 },
    });
    expect(out).toContain("beforeTs: 2016-12-01T14:00:46.409Z");
    expect(out).not.toContain("1480600846409");
  });
});
