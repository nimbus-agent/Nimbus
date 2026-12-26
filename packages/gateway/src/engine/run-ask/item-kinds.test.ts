/** The parts of the kind pass that need no index: `run-ask.item-kinds.test.ts` has the rest. */

import { describe, expect, test } from "bun:test";
import type { RunAskParams } from "../run-ask.ts";
import { mayNamePeople, shouldBuildLocalContext } from "./conversational.ts";
import { contextDate, kindBudgets, questionItemKinds } from "./item-kinds.ts";

const BASE = Date.UTC(2026, 11, 20);

describe("the budget", () => {
  test("splits half the limit between the kinds, the earlier ones taking the odd places", () => {
    expect(kindBudgets(1, 8)).toEqual([4]);
    expect(kindBudgets(2, 8)).toEqual([2, 2]);
    expect(kindBudgets(2, 7)).toEqual([2, 1]);
    expect(kindBudgets(2, 2)).toEqual([1, 0]);
    expect(kindBudgets(1, 1)).toEqual([0]);
    expect(kindBudgets(0, 8)).toEqual([]);
  });
});

describe("the words that name a kind", () => {
  test("whole words only, whatever the case", () => {
    expect(questionItemKinds("When was the last COMMIT?")).toEqual(["git_commit"]);
    expect(questionItemKinds("who committed this")).toEqual(["git_commit"]);
    expect(questionItemKinds("recommit the plan")).toEqual([]);
    expect(questionItemKinds("a noncommittal answer")).toEqual([]);
    expect(questionItemKinds("list the dependencies")).toEqual(["dependency"]);
    expect(questionItemKinds("the independent services")).toEqual([]);
  });

  test("`depend` needs a word about packages beside it", () => {
    expect(questionItemKinds("Which npm packages does this repository depend on?")).toEqual([
      "dependency",
    ]);
    expect(questionItemKinds("what does the deploy depend on?")).toEqual([]);
    expect(questionItemKinds("which libraries does it depend on, and the last commits?")).toEqual([
      "git_commit",
      "dependency",
    ]);
  });
});

describe("an item's own time", () => {
  test("is given only for a pair whose writer stores it, and only when it is a real time", () => {
    expect(contextDate("filesystem", "git_commit", BASE)).toBe("2026-12-20T00:00:00.000Z");
    expect(contextDate("filesystem", "dependency", BASE)).toBeUndefined();
    expect(contextDate("github", "git_commit", BASE)).toBeUndefined();
    expect(contextDate("discord", "message", BASE)).toBeUndefined();
    expect(contextDate("filesystem", "git_commit", 0)).toBeUndefined();
    expect(contextDate("filesystem", "git_commit", undefined)).toBeUndefined();
    expect(contextDate("filesystem", "git_commit", Number.NaN)).toBeUndefined();
  });
});

describe("whether a person may be named", () => {
  const router = (onlyLocal: boolean, airGap: boolean) =>
    ({
      answersOnlyLocally: () => Promise.resolve(onlyLocal),
      enforcesAirGap: () => airGap,
      // The local router is preferred throughout: what is tested is where the answer can go.
      prefersLocal: () => true,
    }) as unknown as NonNullable<RunAskParams["llmRouter"]>;
  const params = (over: Partial<RunAskParams>): RunAskParams =>
    ({ offerConnectorWriteTools: true, paths: {}, ...over }) as RunAskParams;
  const agent = {} as NonNullable<RunAskParams["conversationalAgent"]>;

  test("yes when every route is local and no agent can take over", async () => {
    expect(await mayNamePeople(params({ llmRouter: router(true, false) }))).toBe(true);
    // An agent is configured, but air-gap refuses the fallback to it.
    expect(
      await mayNamePeople(params({ llmRouter: router(true, true), conversationalAgent: agent })),
    ).toBe(true);
  });

  test("no on a turn that is not the local owner's, whatever model answers it", async () => {
    // ChatOps, HTTP and MCP turns post the reply elsewhere, and are never offered writes.
    const llmRouter = router(true, true);
    expect(await mayNamePeople(params({ llmRouter, offerConnectorWriteTools: false }))).toBe(false);
    const demo = { demo: true } as RunAskParams["paths"];
    expect(await mayNamePeople(params({ llmRouter, paths: demo }))).toBe(false);
  });

  test("the context is built whenever the local router answers, air-gap included", () => {
    const prefers = (prefersLocal: boolean, airGap: boolean) =>
      ({
        prefersLocal: () => prefersLocal,
        enforcesAirGap: () => airGap,
      }) as unknown as NonNullable<RunAskParams["llmRouter"]>;
    const built = (llmRouter: RunAskParams["llmRouter"]) =>
      shouldBuildLocalContext(
        params({ conversationalAgent: agent, ...(llmRouter === undefined ? {} : { llmRouter }) }),
      );
    expect(built(prefers(true, false))).toBe(true);
    expect(built(prefers(false, true))).toBe(true);
    expect(built(prefers(false, false))).toBe(false);
    expect(built(undefined)).toBe(false);
  });

  test("no when a remote route is eligible, or when the agent can take over a failed local turn", async () => {
    expect(await mayNamePeople(params({ llmRouter: router(false, false) }))).toBe(false);
    expect(await mayNamePeople(params({ llmRouter: router(false, true) }))).toBe(false);
    expect(
      await mayNamePeople(params({ llmRouter: router(true, false), conversationalAgent: agent })),
    ).toBe(false);
  });

  test("no when there is no router, or one that cannot say", async () => {
    expect(await mayNamePeople(params({}))).toBe(false);
    const mute = {} as unknown as NonNullable<RunAskParams["llmRouter"]>;
    expect(await mayNamePeople(params({ llmRouter: mute }))).toBe(false);
    const throws = {
      answersOnlyLocally: () => Promise.reject(new Error("no route table")),
      enforcesAirGap: () => true,
      prefersLocal: () => true,
    } as unknown as NonNullable<RunAskParams["llmRouter"]>;
    expect(await mayNamePeople(params({ llmRouter: throws }))).toBe(false);
  });
});
