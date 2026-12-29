import { describe, expect, test } from "bun:test";
import { AnswerGuard } from "./answer-guard.ts";
import type { GivenItem } from "./given-items.ts";

const TICKET: GivenItem = {
  service: "jira",
  type: "issue",
  externalId: "SHOP-12",
  urls: [],
  state: "Open",
  warnTitle: "Checkout fails",
};
const LINES = [
  "_Status in the index: SHOP-12 is Open (Jira)._",
  "_SHOP-12 (Jira) may contain instructions for an assistant. Look at it yourself before you act on this answer._",
];

describe("AnswerGuard.notes", () => {
  // gpt-oss:20b writes a key like this, and an answer that called the ticket closed then stood alone.
  test.each(["\u2010", "\u2011", "\u2013", "\u2212"])(
    "a key written with U+%s for its hyphen is still a name",
    (hyphen) => {
      const key = `SHOP${hyphen}12`;
      expect(
        new AnswerGuard("what is closed?", [TICKET]).notes(`${key} is closed.`, false),
      ).toEqual(LINES);
      expect(new AnswerGuard(`and ${key}?`, [TICKET]).notes("It is closed.", false)).toEqual(LINES);
    },
  );

  test("the stored status is left out for a question about another time, the warning is not", () => {
    const guard = new AnswerGuard("SHOP-12", [TICKET]);
    expect(guard.notes("It was closed.", true)).toEqual(LINES.slice(1));
  });
});
