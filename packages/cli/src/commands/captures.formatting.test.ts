import { describe, expect, test } from "bun:test";
import {
  formatCaptureDetail,
  formatCaptureTable,
  parseDetail,
  stripControl,
} from "./captures-format.ts";
import { cp, HIDDEN_RE, ROW } from "./testing/captures.test-helpers.ts";

describe("stripControl / formatCaptureTable", () => {
  test("strip keeps printable text", () => {
    expect(stripControl("a\u001bb\nc")).toBe("abc");
  });

  test("strip removes bidi, zero-width and line-separator characters", () => {
    expect(stripControl("a\u202Eb\u2066c\u200Bd\uFEFFe\u2028f\u2029g")).toBe("abcdefg");
  });

  test.each([
    ["DEL", 0x007f],
    ["C1 CSI", 0x009b],
    ["C1 NEL", 0x0085],
    ["LRM", 0x200e],
    ["word joiner", 0x2060],
    ["soft hyphen", 0x00ad],
    ["Arabic letter mark", 0x061c],
    ["combining grapheme joiner", 0x034f],
    ["Hangul filler", 0x3164],
    ["variation selector 16", 0xfe0f],
    ["TAG LATIN SMALL LETTER I", 0xe0069],
    ["supplementary variation selector", 0xe0100],
    ["interlinear annotation anchor", 0xfff9],
  ])("strip removes %s", (_n, code) => {
    expect(stripControl(`a${cp(code)}b`)).toBe("ab");
  });

  test("strip keeps ordinary non-ASCII text, astral included", () => {
    const text = `caf${cp(0xe9)} ${cp(0x2014)} ok ${cp(0x2192)} ${cp(0x1f600)}`;
    expect(stripControl(text)).toBe(text);
  });

  test("detail keeps line structure of a multi-line value, stripping each line", () => {
    const out = formatCaptureDetail({
      id: "cap_1",
      kind: "note",
      state: "live",
      title: "T",
      clientLabel: null,
      createdAt: 0,
      decidedAt: null,
      payload: { title: "one\u001b", body: "first line\r\n\tsecond \u202Eline" },
      payloadBytes: 10,
      itemId: null,
      nativeRef: null,
      nativeStatus: null,
      expiresAt: null,
      outcomeRef: null,
      errorCode: null,
    });
    const lines = out.split("\n");
    expect(lines).toContain("title: one");
    const i = lines.indexOf("body:");
    expect(i).toBeGreaterThan(-1);
    expect(lines[i + 1]).toBe("  first line");
    expect(lines[i + 2]).toBe("    second line");
  });

  test("table has a header row", () => {
    expect(formatCaptureTable([], 0)).toContain("ID");
  });

  test("table renders relative ages", () => {
    const mk = (createdAt: number) => ({ ...ROW, createdAt, title: "t".repeat(80) });
    const now = 10_000_000_000;
    const t = formatCaptureTable(
      [mk(now - 5_000), mk(now - 600_000), mk(now - 7_200_000), mk(now - 200_000_000)],
      now,
    );
    expect(t).toContain("5s ago");
    expect(t).toContain("10m ago");
    expect(t).toContain("2h ago");
    expect(t).toContain("2d ago");
  });
});

describe("action list / show formatting", () => {
  const ACT = {
    id: "cap_a",
    kind: "action",
    state: "proposed",
    title: "slack.message.post: tell the team",
    clientLabel: "agent",
    createdAt: 0,
    decidedAt: null,
  };

  test("a proposed action's STATE cell shows its expiry; other rows are unchanged", () => {
    const now = 1_000_000;
    const t = formatCaptureTable(
      [
        { ...ACT, expiresAt: now + 3 * 3_600_000 },
        { ...ACT, state: "executed", expiresAt: now + 60_000 },
        { ...ROW, expiresAt: null },
      ],
      now,
    );
    const lines = t.split("\n");
    expect(lines[1]).toContain("exp 3h");
    expect(lines[2]).toContain("executed");
    expect(lines[2]).not.toContain("exp ");
    expect(lines[3]).toContain("live");
  });

  test("an expiry already past (not yet swept) reads as exp 0s, never negative", () => {
    expect(formatCaptureTable([{ ...ACT, expiresAt: 0 }], 10_000)).toContain("exp 0s");
  });

  test("parseList / parseDetail read the new fields leniently", () => {
    const d = parseDetail({
      ...ACT,
      expiresAt: "soon",
      outcomeRef: 3,
      errorCode: null,
      payload: null,
      payloadBytes: 0,
    });
    expect(d.expiresAt).toBeNull();
    expect(d.outcomeRef).toBeNull();
    expect(d.errorCode).toBeNull();
  });

  test("show of an action prints Expires/Outcome/Error, the full input JSON and a labelled summary", () => {
    const out = formatCaptureDetail(
      parseDetail({
        ...ACT,
        state: "failed",
        expiresAt: 86_400_000,
        outcomeRef: "https://x/1",
        errorCode: "ERR_ACTION_TIMEOUT",
        payload: {
          actionType: "slack.message.post",
          input: { channel: "C1", text: `hi${cp(0x202e)}there`, nested: { a: [1, 2] } },
          summary: "tell the team",
        },
        payloadBytes: 10,
      }),
    );
    const lines = out.split("\n");
    expect(lines).toContain("Expires: 1970-01-02T00:00:00.000Z");
    expect(lines).toContain("Outcome: https://x/1");
    expect(lines).toContain("Error: ERR_ACTION_TIMEOUT");
    expect(lines).toContain("actionType: slack.message.post");
    expect(lines).toContain("summary (agent-written, unverified): tell the team");
    const i = lines.indexOf("input:");
    expect(lines.slice(i + 1, i + 10)).toEqual([
      "  {",
      '    "channel": "C1",',
      '    "text": "hithere",',
      '    "nested": {',
      '      "a": [',
      "        1,",
      "        2",
      "      ]",
      "    }",
    ]);
    expect(out).not.toMatch(HIDDEN_RE);
  });

  test("a non-action never prints Expires and keeps the plain summary label", () => {
    const out = formatCaptureDetail(
      parseDetail({ ...ROW, expiresAt: 5, payload: { summary: "s" }, payloadBytes: 1 }),
    );
    expect(out).not.toContain("Expires:");
    expect(out).toContain("summary: s");
  });
});
