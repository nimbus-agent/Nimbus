import { describe, expect, test } from "bun:test";
import {
  beforeReaderArgsProblem,
  beforeReaderProblems,
  beforeReaderSelectionProblems,
  pickBeforeReaderArgs,
} from "./before-reader.ts";
import {
  BEFORE_STATE_MAX_FIELDS,
  type BeforeStateRead,
  type BeforeStateReader,
  beforeReaderArgKeys,
  type ConnectorWriteRow,
  row,
  withBefore,
  withPreview,
} from "./types.ts";

// Synthetic rows for the reader checks; the production readers (B1) are tested at the end.
const PREVIEWED = withPreview(row("jira_issue_update", "jira.issue.update", "mesh", 2), {
  target: "{issueKey}",
  summary: "Update {issueKey}",
  fields: [{ key: "summary", label: "Summary", kind: "text" }],
});

const READER: BeforeStateReader = {
  tool: "jira_issue_get",
  argKeys: ["issueKey"],
  args: (input) => ({ issueKey: input["issueKey"] }),
  select: () => [{ label: "Summary", value: "old" }],
};

function synthetic(reader: BeforeStateReader, base: ConnectorWriteRow = PREVIEWED) {
  return { ...base, before: reader } as ConnectorWriteRow;
}

describe("BeforeStateReader (spec § 5.4)", () => {
  test("the field cap is 20", () => {
    expect(BEFORE_STATE_MAX_FIELDS).toBe(20);
  });

  test("withBefore freezes a valid reader onto a previewed row", () => {
    const r = withBefore(PREVIEWED, READER);
    expect(r.before).toBe(READER);
    expect(Object.isFrozen(r)).toBe(true);
    expect(beforeReaderProblems(r)).toEqual([]);
  });

  test("withBefore refuses a row without a typed preview", () => {
    expect(() =>
      withBefore(row("jira_issue_update", "jira.issue.update", "mesh", 2), READER),
    ).toThrow(/needs a typed preview/);
  });

  test("withBefore refuses an argKey the template does not name", () => {
    expect(() => withBefore(PREVIEWED, { ...READER, argKeys: ["issueKey", "projectKey"] })).toThrow(
      /projectKey/,
    );
  });

  test("withBefore refuses no argKeys and a duplicate argKey", () => {
    expect(() => withBefore(PREVIEWED, { ...READER, argKeys: [] })).toThrow(/at least one/);
    expect(() => withBefore(PREVIEWED, { ...READER, argKeys: ["issueKey", "issueKey"] })).toThrow(
      /duplicate/,
    );
  });

  test("a row without a reader has no problems", () => {
    expect(beforeReaderProblems(PREVIEWED)).toEqual([]);
  });

  test("argKeys must be a subset of the template's target and field keys", () => {
    const p = beforeReaderProblems(synthetic({ ...READER, argKeys: ["projectKey"] }));
    expect(p.join("\n")).toContain("projectKey");
  });

  test("the reader tool must be a read: a write verb, an unknown verb and a write id all fail", () => {
    for (const tool of ["jira_issue_update", "jira_issue_frobnicate", "jira_comment_add"]) {
      const p = beforeReaderProblems(synthetic({ ...READER, tool }));
      expect(p.some((x) => x.includes("not a read"))).toBe(true);
    }
  });

  test("a write id that ends in a read verb is refused (it is a write, whatever its name)", () => {
    const p = beforeReaderProblems(synthetic({ ...READER, tool: "jira_issue_get" }), {
      writeIds: new Set(["jira_issue_get"]),
    });
    expect(p.some((x) => x.includes("not a read"))).toBe(true);
  });

  test("args may read only argKeys: a Proxy throws on any other key", () => {
    const sneaky: BeforeStateReader = {
      ...READER,
      args: (input) => ({ issueKey: input["issueKey"], also: input["summary"] }),
    };
    expect(beforeReaderArgsProblem(sneaky)).toContain("summary");
    expect(beforeReaderProblems(synthetic(sneaky)).join("\n")).toContain("summary");
    // Enumerating the input counts: Object.keys sees argKeys only, so a spread is safe.
    const spread: BeforeStateReader = { ...READER, args: (input) => ({ ...input }) };
    expect(beforeReaderArgsProblem(spread)).toBeUndefined();
    expect(beforeReaderArgsProblem(READER)).toBeUndefined();
  });

  test("an `in` test counts like a read: an argKey passes, any other key is a problem", () => {
    const tests: BeforeStateReader = {
      ...READER,
      args: (input) => ("issueKey" in input ? { issueKey: input["issueKey"] } : undefined),
    };
    expect(beforeReaderArgsProblem(tests)).toBeUndefined();
    const stray: BeforeStateReader = {
      ...READER,
      args: (input) => ("summary" in input ? {} : { issueKey: input["issueKey"] }),
    };
    expect(beforeReaderArgsProblem(stray)).toContain("summary");
  });

  test("beforeReaderProblems also reports a missing preview, no argKeys and a duplicate", () => {
    const noPreview = {
      ...row("jira_issue_update", "jira.issue.update", "mesh", 2),
      before: READER,
    };
    const problems = (r: ConnectorWriteRow): string => beforeReaderProblems(r).join(" | ");
    expect(problems(noPreview)).toContain("needs a typed preview");
    expect(problems(synthetic({ ...READER, argKeys: [] }))).toContain("at least one argKey");
    expect(problems(synthetic({ ...READER, argKeys: ["issueKey", "issueKey"] }))).toContain(
      "duplicate argKey",
    );
  });

  test("a non-Error throw from args is reported by its string form", () => {
    const throwsString: BeforeStateReader = {
      ...READER,
      args: () => {
        throw "plain string";
      },
    };
    expect(beforeReaderArgsProblem(throwsString)).toContain("plain string");
  });

  test("args that throws on the probe is a problem, not a crash", () => {
    const throwing: BeforeStateReader = {
      ...READER,
      args: () => {
        throw new Error("boom");
      },
    };
    expect(beforeReaderArgsProblem(throwing)).toContain("boom");
  });

  test("pickBeforeReaderArgs hands args only the argKeys the input has", () => {
    const picked = pickBeforeReaderArgs(["issueKey", "absent"], {
      issueKey: "NIM-1",
      summary: "new",
    });
    expect(picked).toEqual({ issueKey: "NIM-1" });
    expect(Object.isFrozen(picked)).toBe(true);
    expect(Object.getPrototypeOf(picked)).toBeNull();
  });
});

// ---- B2a: a second read, and the selection's and the guard's inputs ----------------------------

const TWO_PREVIEWED = withPreview(
  row("jira_issue_transition", "jira.issue.transition", "mesh", 2),
  {
    target: "{issueKey}",
    summary: "Move {issueKey} through {transitionId}",
    fields: [{ key: "transitionId", label: "Transition id", kind: "text" }],
  },
);

const TWO_READER: BeforeStateReader = {
  tool: "jira_issue_transitions_list",
  argKeys: ["issueKey", "transitionId"],
  args: (input) => ({ issueKey: input["issueKey"] }),
  also: {
    tool: "jira_issue_get",
    argKeys: ["issueKey"],
    args: (input) => ({ issueKey: input["issueKey"] }),
  },
  select: (_reply, picked) => [{ label: "To", value: String(picked["transitionId"]) }],
};

const GUARD = {
  reason: "the model cannot do this; ask the owner",
  appliesTo: (picked: Readonly<Record<string, unknown>>) => picked["transitionId"] !== undefined,
  allows: () => true,
};

describe("a second read (`also`) and the guard (B2a)", () => {
  test("a valid two-read reader with a guard passes both checks", () => {
    const r = withBefore(TWO_PREVIEWED, { ...TWO_READER, guard: GUARD });
    expect(beforeReaderProblems(r)).toEqual([]);
  });

  test("also with a write tool, a write id, or a non-read verb: a problem each", () => {
    for (const tool of ["jira_issue_update", "jira_comment_add", "jira_issue_frobnicate"]) {
      const p = beforeReaderProblems(
        synthetic(
          { ...TWO_READER, also: { ...(TWO_READER.also as BeforeStateRead), tool } },
          TWO_PREVIEWED,
        ),
      );
      expect(
        p.some((x) => x.includes("also ") && x.includes("not a read")),
        tool,
      ).toBe(true);
    }
  });

  test("also with an undeclared argKey, a duplicate, or none: a problem each, and withBefore throws", () => {
    const base = TWO_READER.also as BeforeStateRead;
    const cases: ReadonlyArray<readonly [readonly string[], RegExp]> = [
      [["issueKey", "summary"], /summary/],
      [["issueKey", "issueKey"], /duplicate/],
      [[], /at least one/],
    ];
    for (const [argKeys, re] of cases) {
      const reader = { ...TWO_READER, also: { ...base, argKeys } };
      expect(beforeReaderProblems(synthetic(reader, TWO_PREVIEWED)).join("\n")).toMatch(re);
      expect(() => withBefore(TWO_PREVIEWED, reader)).toThrow(re);
    }
  });

  test("also.args reading a key outside ITS OWN argKeys is a problem (even one the first read declares)", () => {
    const reader: BeforeStateReader = {
      ...TWO_READER,
      also: {
        tool: "jira_issue_get",
        argKeys: ["issueKey"],
        args: (input) => ({ issueKey: input["issueKey"], t: input["transitionId"] }),
      },
    };
    const p = beforeReaderProblems(synthetic(reader, TWO_PREVIEWED)).join("\n");
    expect(p).toContain("also before reader args reads transitionId");
  });

  test("select reading an undeclared key of the pick is a problem; the declared union is not", () => {
    const sneaky: BeforeStateReader = {
      ...TWO_READER,
      select: (_r, picked) => [{ label: "x", value: String(picked["body"]) }],
    };
    expect(beforeReaderSelectionProblems(sneaky)).toEqual([
      "before reader select reads body, which is not an argKey",
    ]);
    expect(beforeReaderProblems(synthetic(sneaky, TWO_PREVIEWED)).join("\n")).toContain(
      "select reads body",
    );
    // `issueKey` is declared only by `also`, `transitionId` only by the first read: both are in the union.
    const union: BeforeStateReader = {
      ...TWO_READER,
      select: (_r, picked) => [
        { label: "x", value: `${String(picked["issueKey"])}${String(picked["transitionId"])}` },
      ],
    };
    expect(beforeReaderSelectionProblems(union)).toEqual([]);
    // A one-read reader's select may read only its own argKeys.
    const one: BeforeStateReader = {
      ...READER,
      select: (_r, picked) => [{ label: "x", value: String(picked["summary"]) }],
    };
    expect(beforeReaderProblems(synthetic(one)).join("\n")).toContain("select reads summary");
  });

  test("a guard reading an undeclared key (appliesTo or allows) is a problem", () => {
    const applies = {
      ...GUARD,
      appliesTo: (picked: Readonly<Record<string, unknown>>) => picked["assigneeId"] !== undefined,
    };
    const allows = {
      ...GUARD,
      allows: (_r: unknown, picked: Readonly<Record<string, unknown>>) =>
        picked["body"] === undefined,
    };
    expect(beforeReaderSelectionProblems({ ...TWO_READER, guard: applies })).toEqual([
      "before reader guard appliesTo reads assigneeId, which is not an argKey",
    ]);
    expect(beforeReaderSelectionProblems({ ...TWO_READER, guard: allows })).toEqual([
      "before reader guard allows reads body, which is not an argKey",
    ]);
  });

  test("a guard reason must be fixed, non-empty text: withBefore throws and the check reports it", () => {
    for (const [reason, re] of [
      ["", /non-empty/],
      ["   ", /non-empty/],
      ["refused {issueKey}", /placeholder/],
    ] as const) {
      const reader = { ...TWO_READER, guard: { ...GUARD, reason } };
      expect(beforeReaderProblems(synthetic(reader, TWO_PREVIEWED)).join("\n")).toMatch(re);
      expect(() => withBefore(TWO_PREVIEWED, reader)).toThrow(re);
    }
  });

  test("beforeReaderArgKeys is the union of both reads' argKeys, first read first", () => {
    expect(beforeReaderArgKeys(TWO_READER)).toEqual(["issueKey", "transitionId"]);
    expect(
      beforeReaderArgKeys({
        ...TWO_READER,
        argKeys: ["transitionId"],
        also: { ...(TWO_READER.also as BeforeStateRead), argKeys: ["issueKey"] },
      }),
    ).toEqual(["transitionId", "issueKey"]);
    expect(beforeReaderArgKeys(READER)).toEqual(["issueKey"]);
  });
});
