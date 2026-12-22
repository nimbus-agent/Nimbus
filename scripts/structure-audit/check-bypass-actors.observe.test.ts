import { describe, expect, test } from "bun:test";
import type { runGh } from "./_gh-audit.ts";
import { observeRulesets } from "./check-bypass-actors/observe-rulesets.ts";

type Reply = ReturnType<typeof runGh>;

const ok = (stdout: string): Reply => ({ ok: true, stdout, httpStatus: undefined }) as Reply;
const failed = (httpStatus: number | undefined): Reply =>
  ({ ok: false, stdout: "", httpStatus }) as Reply;

/** Answers each `gh api <path>` from `replies`, keyed by the path. */
function ghFrom(replies: Record<string, Reply>): typeof runGh {
  return (cmd) => replies[cmd[2] as string] ?? failed(undefined);
}

const list = (repo: string): string => `repos/nimbus-agent/${repo}/rulesets`;

describe("observeRulesets", () => {
  test("reports the actors of each repo's General ruleset, records only", () => {
    const actor = { actor_type: "OrganizationAdmin", actor_id: null, bypass_mode: "always" };
    const seen = observeRulesets(
      ["a"],
      ghFrom({
        [list("a")]: ok("7\n"),
        [`${list("a")}/7`]: ok(JSON.stringify({ bypass_actors: [actor, "junk", null] })),
      }),
    );
    expect(seen).toEqual({
      observed: { a: [actor] as never },
      unreachable: [],
      absentErrors: [],
      queried: 1,
    });
  });

  test("a repo with no General ruleset, or one without the field, is read as having no actors", () => {
    const seen = observeRulesets(
      ["none", "bare"],
      ghFrom({
        [list("none")]: ok(""),
        [list("bare")]: ok("3"),
        [`${list("bare")}/3`]: ok("{}"),
      }),
    );
    expect(seen.observed).toEqual({ none: [], bare: [] });
    expect(seen.queried).toBe(2);
  });

  test("a 404 is a finding and any other failure is only unreachable, on either read", () => {
    const seen = observeRulesets(
      ["gone", "down", "gone-detail", "down-detail"],
      ghFrom({
        [list("gone")]: failed(404),
        [list("down")]: failed(502),
        [list("gone-detail")]: ok("1"),
        [`${list("gone-detail")}/1`]: failed(404),
        [list("down-detail")]: ok("2"),
        [`${list("down-detail")}/2`]: failed(undefined),
      }),
    );
    expect(seen.absentErrors).toEqual([
      expect.stringContaining("gone: repository not found (HTTP 404 on rulesets)"),
      expect.stringContaining("gone-detail: repository not found (HTTP 404 on rulesets/1)"),
    ]);
    expect(seen.unreachable).toEqual(["down", "down-detail"]);
    expect(seen.observed).toEqual({});
    expect(seen.queried).toBe(0);
  });
});
