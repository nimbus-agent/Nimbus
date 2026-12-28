import { describe, expect, test } from "bun:test";
import { RegistryError } from "@nimbus-dev/registry-format";
import { MaintainError } from "../lib/maintain-shared.ts";
import { type MaintainHandler, runMaintainSubcommand } from "./maintain-run.ts";

async function run(args: string[], handler: MaintainHandler) {
  const errors: string[] = [];
  const code = await runMaintainSubcommand(args, { go: handler }, "Usage: x\n", (text) => {
    errors.push(text);
  });
  return { code, errors };
}

describe("runMaintainSubcommand", () => {
  test("hands the handler the arguments after the subcommand and exits 0", async () => {
    const seen: string[][] = [];
    const result = await run(["go", "a", "--b"], (args) => {
      seen.push(args);
    });
    expect(result).toEqual({ code: 0, errors: [] });
    expect(seen).toEqual([["a", "--b"]]);
  });

  test.each([[[]], [["nope"]]])("prints the usage and exits 2 for %p", async (args) => {
    expect(await run(args, () => {})).toEqual({ code: 2, errors: ["Usage: x\n"] });
  });

  test.each([
    ["a maintainer refusal", new MaintainError("refused"), 2, "refused\n"],
    [
      "a registry-format refusal",
      new RegistryError("ERR_REGISTRY_INDEX_INVALID", "bad index"),
      2,
      "ERR_REGISTRY_INDEX_INVALID: bad index\n",
    ],
    ["an unexpected error", new Error("disk full"), 1, "disk full\n"],
    ["a thrown non-error", "boom", 1, "boom\n"],
  ])("%s exits %d with one line on stderr", async (_label, thrown, code, line) => {
    const result = await run(["go"], async () => {
      throw thrown;
    });
    expect(result).toEqual({ code, errors: [line] });
  });
});
