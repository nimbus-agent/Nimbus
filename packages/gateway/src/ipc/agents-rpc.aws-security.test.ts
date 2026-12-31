// `[aws_security]` as the reports read it: from the owner's file, at every call.
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { threat } from "../agents/_lib/__fixtures__/guardduty-seed.ts";
import { synced } from "../agents/_lib/__fixtures__/posture-seed.ts";
import { freshDb } from "../agents/_lib/__fixtures__/security-seed.ts";
import { dispatchAgentsRpc } from "./agents-rpc.ts";

let db: Database;
let dir: string;
beforeEach(() => {
  db = freshDb();
  dir = mkdtempSync(join(tmpdir(), "nimbus-guardduty-"));
  synced(db, "aws");
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function brief(method: string, params: unknown, toml: string): Promise<string> {
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  const seen: unknown[] = [];
  await dispatchAgentsRpc(method, params, {
    db,
    configDir: dir,
    notify: (_method, p) => seen.push(p),
    caller: { clientId: "c1", kind: "cli" },
  });
  for (let i = 0; i < 500 && seen.length === 0; i++) await Bun.sleep(10);
  return (seen[0] as { brief: string }).brief;
}

test.each([
  ["agents.posture", {}],
  ["agents.securityIncident", { id: "guardduty:00000000000000000000000000000001" }],
])("%s", async (method, params) => {
  threat(db);
  expect(await brief(method, params, "")).toContain("GuardDuty is switched off");
  const on = await brief(method, params, "[aws_security]\nguardduty = true\n");
  expect(on).toContain("GuardDuty is not connected");
  expect(await brief(method, params, "[aws_security]\ntypo = 1\n")).toContain(
    "nimbus config explain aws_security",
  );
});

test.each(["agents.posture", "agents.security"])("%s reads `security_hub` too", async (method) => {
  expect(await brief(method, {}, "")).toContain("AWS Security Hub is switched off");
  const on = await brief(method, {}, "[aws_security]\nsecurity_hub = true\n");
  expect(on).toContain("Security Hub is not connected");
  expect(await brief(method, {}, "[aws_security]\ntypo = 1\n")).toContain(
    "nimbus config explain aws_security",
  );
});
