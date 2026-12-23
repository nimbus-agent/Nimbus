/**
 * I73 (Phase 12 Wave 3): what Okta's log says about colleagues stays in one table that the owner's own surfaces read.
 * No search, agent, HTTP client, LAN peer, embedding, log or share is given any of it. The static half is D59; the
 * sync itself is tested in `test/integration/connectors/okta-sync.test.ts`.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { checkIdentityEvents } from "../../../../scripts/structure-audit/invariants/identity-events.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { LOCAL_ONLY_SYNTHESIS_METHODS } from "../agents/_lib/agent-synthesis-runner.ts";
import {
  eraseIdentityEventsForService,
  identityEventStore,
  startIdentityEventRetention,
} from "../identity-events/store.ts";
import type { IdentityEvent } from "../identity-events/types.ts";
import { LocalIndex } from "../index/local-index.ts";
import { dispatchAgentsRpc, resolveExternalAgentMethod } from "../ipc/agents-rpc.ts";
import { checkLanMethodAllowed } from "../ipc/lan-rpc.ts";
import { isReadOnlyToolId, isReplayableToolId } from "../share/read-tool-registry.ts";

const ORG = "https://acme.okta.com";
const EVENT: IdentityEvent = {
  uuid: "uuid-zq1",
  published: 1,
  eventType: "user.account.lock",
  result: "FAILURE",
  reason: "reason-zq2",
  severity: "WARN",
  actorId: "00uzq3",
  actorType: "User",
  actorLogin: "dana.zq4@acme.example",
  ip: "203.0.113.77",
  country: "country-zq5",
  asOrg: "isp-zq6",
  isProxy: true,
  threatSuspected: true,
  targetIds: ["00uzq7"],
  targetTypes: ["User"],
};

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  identityEventStore(db, new AbortController().signal).save([EVENT], ORG);
});
afterEach(() => db.close());

/** Every table that holds one of the event's own values. */
function holders(): string[] {
  const tables = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  const values = /zq\d|203\.0\.113\.77/;
  return tables
    .map((t) => t.name)
    .filter((name) => values.test(JSON.stringify(db.query(`SELECT * FROM "${name}"`).all())));
}

test("I73: the brief that reads the events is served to the owner's own surfaces alone", async () => {
  expect(LOCAL_ONLY_SYNTHESIS_METHODS.has("agents.securityIncident")).toBe(true);
  const handler = await Bun.file(
    join(import.meta.dir, "../ipc/agents-rpc/handlers-security-incident.ts"),
  ).text();
  expect(handler).toContain("emitSecurityIncidentBrief(");
  expect(handler).not.toContain("runner");
  expect(resolveExternalAgentMethod("securityIncident")).toBeNull();
  expect(() =>
    checkLanMethodAllowed("agents.securityIncident", { peerId: "p", writeAllowed: true }),
  ).toThrow(/not callable over LAN/);
  for (const kind of ["editor", "mcp", "http", "chatops", "fleet", "push", "unknown"] as const) {
    const asked = dispatchAgentsRpc(
      "agents.securityIncident",
      { id: "okta:uuid-zq1" },
      { db, notify: () => {}, caller: { clientId: "c", kind } },
    );
    await expect(asked).rejects.toThrow("ERR_AGENT_FORBIDDEN_CLIENT");
  }
});

describe("I73: an Okta event is in its one table", () => {
  test("storing one puts its values in no other table, so no search, embedding or audit row has them", () => {
    expect(holders()).toEqual(["identity_event"]);
  });

  test("it goes when Okta is removed, and only then", () => {
    eraseIdentityEventsForService(db, "firehydrant");
    expect(holders()).toEqual(["identity_event"]);
    eraseIdentityEventsForService(db, "okta");
    expect(holders()).toEqual([]);
  });

  test("it goes 90 days after it happened, with no sync at all, and a pass that fails says so", () => {
    const old = Date.now() - 90 * 86_400_000;
    db.run("UPDATE identity_event SET published = ?", [old + 60_000]);
    const failed: unknown[] = [];
    const pass = () => startIdentityEventRetention(db, (err) => failed.push(err))();
    pass();
    expect(holders()).toEqual(["identity_event"]);
    db.run("UPDATE identity_event SET published = ?", [old - 1]);
    pass();
    expect(holders()).toEqual([]);
    expect(failed).toEqual([]);
    db.run("DROP TABLE identity_event");
    pass();
    expect(failed).toHaveLength(1);
  });

  test("nothing is stored after the run was stopped for a removal", () => {
    const stop = new AbortController();
    const store = identityEventStore(db, stop.signal);
    store.keepOnly("https://other.okta.com", false);
    stop.abort();
    expect(() => store.save([EVENT], ORG)).toThrow();
    expect(holders()).toEqual([]);
  });

  test("a LAN peer cannot ask for it with SQL of its own", () => {
    expect(() =>
      checkLanMethodAllowed("index.querySql", { peerId: "p", writeAllowed: true }),
    ).toThrow(/not callable over LAN/);
  });
});

test("I73: the read of one Okta user is for the owner's approval prompt, never for a share file", () => {
  expect(isReadOnlyToolId("okta_user_get")).toBe(true);
  for (const id of ["okta_user_get", "okta_okta_user_get", "okta_user_suspend"]) {
    expect(isReplayableToolId(id)).toBe(false);
  }
  expect(isReplayableToolId("jira_issue_get")).toBe(true);
});

test("I73, the static half: the real files pass, and a second reader of the table is caught", async () => {
  const paths = [
    "identity-events/store.ts",
    "connectors/okta-sync.ts",
    "connectors/okta-events.ts",
    "commands/data-delete.ts",
    "index/item-store.ts",
    "index/identity-event-v124-sql.ts",
    "index/okta-access-v125-sql.ts",
    "index/migrations/column-steps.ts",
    "platform/assemble/index-retention-sidecars.ts",
    "agents/_lib/security-incident-ref.ts",
    "agents/_lib/security-incident-queries.ts",
  ];
  const files = await Promise.all(
    paths.map(async (p) => {
      const relPath = `packages/gateway/src/${p}`;
      return { relPath, contents: await read(relPath) };
    }),
  );
  expect(checkIdentityEvents(files)).toEqual([]);
  const reader = {
    relPath: "packages/gateway/src/agents/x.ts",
    contents: "db.query('SELECT actor_login FROM identity_event')",
  };
  expect(checkIdentityEvents([...files, reader]).map((v) => v.rule)).toEqual([
    "identity-event-table",
  ]);
});
