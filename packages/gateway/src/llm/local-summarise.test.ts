import { describe, expect, test } from "bun:test";
import { summariseLocally } from "./local-summarise.ts";
import type { LlmRouter } from "./router.ts";

function router(provider: { isLocal: boolean } | undefined): {
  readonly router: LlmRouter;
  readonly prompts: unknown[];
} {
  const prompts: unknown[] = [];
  const fake = {
    selectProvider: async () =>
      provider === undefined
        ? undefined
        : {
            isLocal: provider.isLocal,
            generate: async (opts: unknown) => {
              prompts.push(opts);
              return { text: "answer" };
            },
          },
  };
  return { router: fake as unknown as LlmRouter, prompts };
}

describe("summariseLocally", () => {
  test("sends the prompt to a local provider at temperature 0", async () => {
    const r = router({ isLocal: true });
    expect(await summariseLocally(r.router, "p")).toBe("answer");
    expect(r.prompts).toEqual([{ task: "summarisation", prompt: "p", temperature: 0 }]);
  });

  test("never sends the prompt to a remote provider", async () => {
    const r = router({ isLocal: false });
    expect(await summariseLocally(r.router, "p")).toBeNull();
    expect(r.prompts).toEqual([]);
  });

  test("answers null when no provider is available", async () => {
    expect(await summariseLocally(router(undefined).router, "p")).toBeNull();
  });
});
