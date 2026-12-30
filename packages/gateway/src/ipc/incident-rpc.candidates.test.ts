import { afterEach, beforeEach, expect, test } from "bun:test";
import { renderCandidates } from "../agents/_lib/incident-candidates-render.ts";
import { dbRun } from "../db/write.ts";
import { configMap, T0, writeDeployment } from "../incident/__fixtures__/index-writers.ts";
import { writePagerdutyIncident } from "../incident/__fixtures__/trigger-writers.ts";
import { setCause } from "../incident/cause-store.ts";
import type { IncidentRecordV1 } from "../incident/incident-record-types.ts";
import { getByTriggerItem } from "../incident/incident-store.ts";
import { recordCandidates } from "../incident/record-candidates.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { dispatchIncidentRpc } from "./incident-rpc.ts";
import { dispatchPostmortemRpc } from "./postmortem-rpc.ts";
import { cfg, dbs, NOW, resolver, setup } from "./testing/incident-rpc.test-helpers.ts";

const MIN = 60_000;
const HEADING = "## Deployments that may matter";
type Configs = () => ReadonlyMap<string, ServiceConfig>;
const readable: Configs = () => configMap(cfg);
const unreadable: Configs = () => {
  throw new Error("SETTINGS-TEXT");
};

let s: ReturnType<typeof setup>;
let itemId: string;
beforeEach(async () => {
  s = setup();
  const at = (minute: number, letter: string): string =>
    writeDeployment(s.db, resolver, {
      startedAtMs: T0 + minute * MIN,
      sha: letter.repeat(40),
      runId: String(minute),
    });
  at(-600, "a");
  at(20, "b");
  const event = { id: "PC1", openedAtMs: T0 + 30 * MIN, priority: "P1" };
  writePagerdutyIncident(s.db, event, resolver);
  itemId = writePagerdutyIncident(
    s.db,
    { ...event, status: "resolved", resolvedAtMs: T0 + 50 * MIN },
    resolver,
  );
  await s.engine.assembleNow(itemId);
  at(40, "a");
});
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

const stored = (): IncidentRecordV1 =>
  JSON.parse(getByTriggerItem(s.db, itemId)?.record_json ?? "null") as IncidentRecordV1;

/** The record as a version of Nimbus without the list stored it. */
function withoutList(): void {
  const record = stored();
  const { candidates: _gone, ...change } = record.change;
  dbRun(s.db, "UPDATE incident_record SET record_json = ? WHERE trigger_item_id = ?", [
    JSON.stringify({ ...record, change }),
    itemId,
  ]);
}

async function ask(method: string, configs: Configs = readable): Promise<unknown> {
  const params = { id: itemId };
  const ctx = {
    db: s.db,
    engine: s.engine,
    dependsOn: () => new Map(),
    serviceConfigs: configs,
    now: () => NOW,
  };
  const out =
    method === "incident.postmortem"
      ? await dispatchPostmortemRpc(
          method,
          params,
          { ...ctx, runner: () => undefined },
          { kind: "cli", clientId: "c" },
          undefined,
        )
      : await dispatchIncidentRpc(method, params, ctx, { kind: "cli" });
  if (out.kind === "miss") throw new Error(`miss ${method}`);
  return out.value;
}

const got = async (configs?: Configs): Promise<unknown> =>
  ((await ask("incident.get", configs)) as { record: { candidates: unknown } }).record.candidates;
const markdownOf = async (method: string, configs?: Configs): Promise<string> =>
  ((await ask(method, configs)) as { markdown: string }).markdown;

test("the record, the investigation and the post-mortem show the same block", async () => {
  const read = recordCandidates(s.db, stored(), null);
  if (read === null) throw new Error("no candidates");
  const block = renderCandidates(read);
  expect(block).toContain("### More than timing");
  expect(block).toContain("Undone 10 min after the alert, an earlier commit was deployed again");
  expect(await got()).toEqual({ status: "ok", markdown: block });
  const investigation = await markdownOf("incident.investigate");
  expect(investigation.split(block)).toHaveLength(2);
  const draft = await markdownOf("incident.postmortem");
  expect(draft.split(block.slice(HEADING.length))).toHaveLength(2);
  expect(draft).not.toContain("- The last deployment before the alert");
  expect(await markdownOf("incident.postmortem")).toBe(draft);
});

test("what an answer carries survives being sent as JSON", async () => {
  const { investigation } = (await ask("incident.investigate")) as { investigation: unknown };
  expect(JSON.parse(JSON.stringify(investigation))).toEqual(investigation as object);
  expect(JSON.stringify(investigation)).toContain('"by":"redeployment"');
});

test("a record from before the list gets one worked out now", async () => {
  withoutList();
  expect(await got()).toMatchObject({ status: "ok" });
  for (const method of ["incident.investigate", "incident.postmortem"]) {
    expect(await markdownOf(method)).toContain("worked out now, not when the incident opened");
  }
});

test("and says so when the settings cannot be read", async () => {
  withoutList();
  const said = (await got(unreadable)) as { status: string; markdown: string };
  expect(said.status).toBe("ok");
  expect(said.markdown).toContain("could not be worked out for this older record");
  for (const method of ["incident.investigate", "incident.postmortem"]) {
    const text = await markdownOf(method, unreadable);
    expect(text).toContain("could not be worked out for this older record");
    expect(text).not.toContain("SETTINGS-TEXT");
  }
});

test("the owner's mark is in every answer, also when the list cannot be worked out", async () => {
  const deploymentId = stored().change.candidates?.items[0]?.deployment.id ?? "";
  setCause(s.db, getByTriggerItem(s.db, itemId)?.id ?? "", {
    verdict: "deployment",
    deploymentId,
    recordVersion: 1,
    decidedAtMs: NOW,
  });
  const each = async (configs?: Configs): Promise<string[]> => [
    ((await got(configs)) as { markdown: string }).markdown,
    await markdownOf("incident.investigate", configs),
    await markdownOf("incident.postmortem", configs),
  ];
  for (const text of await each()) expect(text).toContain("### Confirmed by you");
  withoutList();
  for (const text of await each(unreadable)) expect(text).toContain(`\`${deploymentId}\``);
});

test("a record without a service has none, and the post-mortem says why", async () => {
  const record = stored();
  dbRun(s.db, "UPDATE incident_record SET record_json = ? WHERE trigger_item_id = ?", [
    JSON.stringify({
      ...record,
      binding: { bound: false, service: null, via: null, unboundReason: "x" },
      change: { skipped: "unbound", deployment: null, pr: null, ci: null, graphCorrelated: false },
    }),
    itemId,
  ]);
  expect(await got()).toBeNull();
  expect(await markdownOf("incident.investigate")).not.toContain(HEADING);
  expect(await markdownOf("incident.postmortem")).toContain("_Skipped: no bound service._");
});
