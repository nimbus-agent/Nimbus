import { expect, test } from "bun:test";
import { briefForModel } from "./brief-for-model.ts";
import type { SynthInput } from "./brief-kinds.ts";

const LIST = { items: [{ deployment: { id: "deployment:1" } }] };
const brief = (over: object): SynthInput => over as unknown as SynthInput;

test("the deployments that may matter are left out wherever an incident brief carries them", () => {
  const change = { lastDeployment: { id: "deployment:0" } };
  expect(
    briefForModel(
      brief({
        kind: "incident_postmortem",
        candidates: { status: "stored", list: LIST },
        record: { version: 2, change: { ...change, candidates: LIST } },
      }),
    ),
  ).toEqual({ kind: "incident_postmortem", record: { version: 2, change } });
  expect(
    briefForModel(
      brief({ kind: "incident_investigation", investigation: { leads: [], candidates: LIST } }),
    ),
  ).toEqual({ kind: "incident_investigation", investigation: { leads: [] } });
});

test("any other brief goes as it is", () => {
  const other = brief({ kind: "glossary", candidates: LIST });
  expect(briefForModel(other)).toBe(other);
});
