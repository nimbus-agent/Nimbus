import { describe, expect, test } from "bun:test";
import { BODY_MAX_PROSE } from "../index/body-caps.ts";
import { CaptureError } from "./capture-types.ts";
import {
  referencedItemIds,
  validateCapturePayload,
  validateNotePayload,
} from "./capture-validate.ts";
import { code } from "./testing/capture-validate.test-helpers.ts";

describe("action payload (PR 3)", () => {
  const ok = {
    actionType: "slack.message.post",
    input: { channel: "C1", text: "hi" },
    summary: "why",
  };
  test("rebuilds exactly {actionType, input, summary}; siblings dropped; input verbatim", () => {
    const v = validateCapturePayload("action", { ...ok, extra: 1 }, 0);
    expect(v).toEqual({ kind: "action", payload: ok });
  });
  test("an mcpToolId key in input REFUSES (never dropped)", () => {
    expect(() =>
      validateCapturePayload("action", { ...ok, input: { mcpToolId: "x", text: "hi" } }, 0),
    ).toThrow(/mcpToolId/);
  });
  test("an mcpToolId key beside actionType REFUSES too", () => {
    expect(() =>
      validateCapturePayload("action", { ...ok, mcpToolId: "slack_admin_delete" }, 0),
    ).toThrow(/mcpToolId/);
  });
  test.each([[0x200e], [0x200f], [0x2060], [0x2063], [0x00ad], [0x061c], [0x180e]])(
    "code point %d is stripped from stored prose (widened Trojan-Source set)",
    (cp) => {
      const v = validateCapturePayload(
        "action",
        { ...ok, summary: `a${String.fromCodePoint(cp)}b` },
        0,
      );
      expect(v.kind === "action" && v.payload.summary).toBe("ab");
    },
  );
  test("the widened set also strips from note bodies", () => {
    const p = validateNotePayload({ body: `a${String.fromCodePoint(0x200e)}b` });
    expect(p.body).toBe("ab");
  });
  test.each([[null], [[]], ["s"], [3]])("input %p refuses", (input) => {
    expect(() => validateCapturePayload("action", { ...ok, input }, 0)).toThrow(CaptureError);
  });
  test("actionType must be a non-empty string at most 128 with no whitespace", () => {
    for (const t of ["", " ", "a".repeat(129), 7, "slack. message"]) {
      expect(() => validateCapturePayload("action", { ...ok, actionType: t }, 0)).toThrow(
        CaptureError,
      );
    }
  });
  test.each([
    ["ESC", 0x1b],
    ["RLO", 0x202e],
    ["ZWSP", 0x200b],
    ["NUL", 0x00],
    ["TAG", 0xe0041],
  ])("an actionType carrying %s REFUSES (structure, never stripped)", (_name, cp) => {
    expect(
      code(() =>
        validateCapturePayload(
          "action",
          { ...ok, actionType: `mcp_echo.echo${String.fromCodePoint(cp)}` },
          0,
        ),
      ),
    ).toBe("ERR_CAPTURE_INVALID");
  });
  test("an actionType outside [A-Za-z0-9_.-] refuses; one inside is kept verbatim", () => {
    for (const t of [
      "slack.message.post;rm",
      "mcp_echo.e/cho",
      'a"b',
      `mcp_echo.${String.fromCodePoint(0xe9)}cho`,
    ]) {
      expect(code(() => validateCapturePayload("action", { ...ok, actionType: t }, 0))).toBe(
        "ERR_CAPTURE_INVALID",
      );
    }
    const v = validateCapturePayload("action", { ...ok, actionType: "mcp_a-b.do_it-2" }, 0);
    expect(v.kind === "action" && v.payload.actionType).toBe("mcp_a-b.do_it-2");
  });
  test("summary truncates at 300 and is control-stripped; missing summary refuses", () => {
    const esc = String.fromCodePoint(0x1b);
    const v = validateCapturePayload(
      "action",
      { ...ok, summary: `a${esc}[2J${"x".repeat(400)}` },
      0,
    );
    expect(v.kind === "action" && v.payload.summary.length).toBeLessThanOrEqual(300);
    expect(v.kind === "action" && v.payload.summary.includes(esc)).toBe(false);
    expect(() =>
      validateCapturePayload("action", { actionType: ok.actionType, input: {} }, 0),
    ).toThrow();
  });
  test("the 320 KiB action cap refuses", () => {
    expect(() =>
      validateCapturePayload("action", { ...ok, input: { text: "x".repeat(330_000) } }, 0),
    ).toThrow(/exceeds/);
  });
  test("input values are NOT stripped: what is approved is what is sent", () => {
    const rlo = String.fromCodePoint(0x202e);
    const v = validateCapturePayload("action", { ...ok, input: { text: `a${rlo}b` } }, 0);
    expect(v.kind === "action" && v.payload.input["text"]).toBe(`a${rlo}b`);
  });
  test("referencedItemIds is empty for an action", () => {
    expect(referencedItemIds(validateCapturePayload("action", ok, 0))).toEqual([]);
  });
});

describe("the action payload cap (AD3a-2a)", () => {
  // A payload of EXACTLY `bytes` UTF-8 bytes of JSON: pad the one free-text `input` string.
  function actionOfBytes(bytes: number): unknown {
    const base = { actionType: "github.file.commit", input: { text: "" }, summary: "s" };
    const empty = Buffer.byteLength(JSON.stringify(base), "utf8");
    return { ...base, input: { text: "a".repeat(bytes - empty) } };
  }
  test("an action of 65,537 bytes is accepted and one of 327,680 too; 327,681 is refused", () => {
    expect(validateCapturePayload("action", actionOfBytes(65_537), 0).kind).toBe("action");
    expect(validateCapturePayload("action", actionOfBytes(327_680), 0).kind).toBe("action");
    expect(code(() => validateCapturePayload("action", actionOfBytes(327_681), 0))).toBe(
      "ERR_CAPTURE_INVALID",
    );
  });
  test("an action of 65,536 bytes still passes (the old boundary is not lowered)", () => {
    expect(validateCapturePayload("action", actionOfBytes(65_536), 0).kind).toBe("action");
  });
  test("a note is still capped at 65,536 bytes", () => {
    const refs = Array.from({ length: 10 }, (_, i) => `${String(i)}${"語".repeat(511)}`);
    const tags = Array.from({ length: 10 }, (_, i) => `${String(i)}${"語".repeat(49)}`);
    expect(
      code(() =>
        validateCapturePayload(
          "note",
          { title: "語".repeat(200), body: "語".repeat(BODY_MAX_PROSE), tags, relatesTo: refs },
          0,
        ),
      ),
    ).toBe("ERR_CAPTURE_INVALID");
  });
  test("a 96 KiB-character commit input and a 51,200-byte template survive validation", () => {
    const files = [{ path: "a.txt", content: "x".repeat(96 * 1024) }];
    const v = validateCapturePayload(
      "action",
      { actionType: "github.file.commit", input: { files }, summary: "s" },
      0,
    );
    expect(v.kind).toBe("action");
    const t = validateCapturePayload(
      "action",
      {
        actionType: "iac.cloudformation.deploy",
        input: { template: "t".repeat(51_200) },
        summary: "s",
      },
      0,
    );
    expect(t.kind).toBe("action");
  });
});
