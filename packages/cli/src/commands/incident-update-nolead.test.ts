import { describe, expect, test } from "bun:test";

import { realUpdateFs, runUpdateWith } from "./incident-update.ts";

const REC = "inc_0123456789abcdef";

async function draftWithSynthesis(synthesis: Record<string, unknown>): Promise<string> {
  const err: string[] = [];
  const ipc = {
    call: async (method: string) =>
      method === "session.declareKind"
        ? {}
        : {
            recordId: REC,
            version: 1,
            currentVersion: 1,
            audience: "stakeholders",
            text: "FACTS\n",
            lead: null,
            synthesis,
          },
  };
  await runUpdateWith(
    ipc as never,
    { mode: "draft", id: REC, json: false, force: false, synthesize: true },
    { out: () => {}, err: (s: string) => err.push(s) },
    realUpdateFs,
  );
  return err.join("");
}

describe("incident update synthesis note: a model that wrote no lead", () => {
  test.each(["no_lead", "unchanged"])(
    "reason %s says the model wrote no lead paragraph",
    async (reason) => {
      const note = await draftWithSynthesis({ attempted: true, used: false, reason });
      expect(note).toContain("The model did not write a lead paragraph");
      expect(note).toContain("deterministic update");
      expect(note).not.toContain("lead was not used");
    },
  );
});
