import { describe, expect, test } from "bun:test";
import { eventKindOf, linkPrefixFor, parseLinkPrefix } from "./action-links.ts";

const ID = "inc_0123456789abcdef";
const SHA = "a".repeat(64);
const head = (version: string): string => `{"incident":{"id":"${ID}","version":${version}}`;

describe("parseLinkPrefix on damaged rows", () => {
  test("refuses a version outside 1 to 1,000,000, whole row or cut row", () => {
    for (const version of ["0", "1000001"]) {
      expect(parseLinkPrefix(`${head(version)}}`)).toBeUndefined();
      expect(
        parseLinkPrefix(`${head(version)},"promptSha256":"${SHA}","prompt":"ab`),
      ).toBeUndefined();
    }
  });

  test("a prompt key that carries no well-formed prompt is not a link", () => {
    expect(parseLinkPrefix(`${head("1")},"promptSha256":"short"}`)).toBeUndefined();
  });

  test("a prompt that does not decode is empty and marked cut", () => {
    const whole = parseLinkPrefix(`${head("1")},"promptSha256":"${SHA}","prompt":"a\\qb"}`);
    expect(whole?.prompt).toEqual({ sha256: SHA, text: "", cut: true });
    const cut = parseLinkPrefix(`${head("1")},"promptSha256":"${SHA}","prompt":"a\\qb`);
    expect(cut?.prompt).toEqual({ sha256: SHA, text: "", cut: true });
  });
});

describe("linkPrefixFor", () => {
  test("is the row's first 40 characters for a well-formed id, and nothing otherwise", () => {
    expect(linkPrefixFor(ID)).toBe(`{"incident":{"id":"${ID}"`);
    expect(linkPrefixFor("inc_%")).toBeUndefined();
  });
});

describe("eventKindOf", () => {
  test("an undo is an undo whatever its verdict", () => {
    expect(eventKindOf({ actionType: "x.undo", hitlStatus: "rejected" })).toBe("action_undone");
    expect(eventKindOf({ actionType: "x", hitlStatus: "rejected" })).toBe("action_denied");
    expect(eventKindOf({ actionType: "x", hitlStatus: "approved" })).toBe("action_approved");
  });
});
