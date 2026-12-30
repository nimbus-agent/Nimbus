// The incident engine's part of the gateway's start (I57): the passes before the mesh with their stops, and the
// owner's context, whose remediation, runbooks and live read run on one executor that is bound late or never.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRecord } from "../../incident/__fixtures__/record-builder.ts";
import { listFindings } from "../../incident/finding-store.ts";
import { upsertIncidentRecord } from "../../incident/incident-store.ts";
import { type Investigation, investigateRecord } from "../../incident/investigate.ts";
import type { MakeExecutor } from "../../incident/remediation.ts";
import { addRegisteredRoot } from "../../index/registered-roots-store.ts";
import { setGatewayEventBroadcast } from "../../ipc/gateway-events.ts";
import type { PushedProposal } from "../../oncall-push/push-runner.ts";
import { bootIncident, startIncidentSidecars } from "./incident-boot.ts";
import { setupBootModuleTests, until } from "./testing/boot-modules.test-helpers.ts";

const fixture = setupBootModuleTests();

const PAYMENTS = [
  "[ci.service.payments]",
  'repos = ["github:acme/payments"]',
  'depends_on = ["ledger"]',
  'sentry_projects = ["payments-api"]',
  "",
  "[ci.service.ledger]",
  'repos = ["github:acme/ledger"]',
  "",
].join("\n");
const MALFORMED = `${PAYMENTS}bogus_key = 1\n`;

afterEach(() => setGatewayEventBroadcast(undefined));

describe("the passes that need no connector", () => {
  const OVERDUE = [
    "[[incident.expect]]",
    'kind = "sync"',
    'service = "github"',
    'max_gap = "2h"',
    "",
  ].join("\n");

  function start(paths = fixture.paths): string[] {
    const events: string[] = [];
    setGatewayEventBroadcast((_method, params) => {
      events.push(JSON.stringify([params["kind"], params["payload"]]));
    });
    startIncidentSidecars({
      db: fixture.db,
      paths,
      notifications: fixture.notifications,
      syncLogger: fixture.logger,
      sidecarStops: fixture.stops,
    });
    return events;
  }
  const findings = () => listFindings(fixture.db, { all: false, limit: 10 });

  test("both start with a stop, and an overdue expectation is a finding, a toast with a count and an event", async () => {
    fixture.writeToml(OVERDUE);
    const events = start();
    expect(fixture.stops).toHaveLength(2);
    await until(() => events.length > 0);
    expect(findings().map((f) => f.service)).toEqual(["github"]);
    expect(fixture.toasts).toEqual([
      "Nimbus: 1 expected event is overdue (nimbus incident findings)",
    ]);
    expect(events).toEqual(['["incident.finding",{"opened":1,"cleared":0}]']);
  });

  test("a demo gateway finds the same and shows nothing outside itself (I41)", async () => {
    fixture.writeToml(OVERDUE);
    const events = start(fixture.demoPaths);
    await until(() => events.length > 0);
    expect(findings()).toHaveLength(1);
    expect(fixture.toasts).toEqual([]);
  });

  test("a pass that fails is a line in the log, never a gateway that stops", async () => {
    fixture.db.run("DROP TABLE incident_finding");
    fixture.db.run("DROP TABLE incident_record");
    fixture.writeToml(OVERDUE);
    start();
    await until(() => fixture.logLines.length >= 2);
    const log = fixture.logLines.join("");
    expect(log).toContain("incident record retention pass failed");
    expect(log).toContain("incident predict pass failed");
  });
});

describe("the owner's context", () => {
  function boot() {
    const ipcOpts: Parameters<typeof bootIncident>[0]["ipcOpts"] = {};
    let topProposal: ((recordId: string) => PushedProposal | null) | undefined;
    const steps = { n: 0 };
    const incidentEngine = {
      decide: async () => {
        steps.n += 1;
      },
    } as Parameters<typeof bootIncident>[0]["incidentEngine"];
    const threatSteps: string[] = [];
    const threatEngine = {
      step: async (cause) => {
        threatSteps.push(cause);
      },
    } as Parameters<typeof bootIncident>[0]["threatEngine"];
    const { bindIncidentExecutor } = bootIncident({
      db: fixture.db,
      paths: fixture.paths,
      ipcOpts,
      incidentEngine,
      threatEngine,
      sidecarStops: fixture.stops,
      oncallPush: {
        bindTopProposal: (read) => {
          topProposal = read;
        },
      },
    });
    const ctx = ipcOpts.incidentRpcCtx;
    const live = ipcOpts.investigationLive;
    if (ctx?.remediation === undefined || ctx.runbooks === undefined || live === undefined) {
      throw new Error("the start left a part of the incident context out");
    }
    const { remediation, runbooks } = ctx;
    return {
      threatEngine,
      threatSteps,
      ctx,
      remediation,
      runbooks,
      live,
      topProposal,
      bindIncidentExecutor,
      incidentEngine,
      steps,
    };
  }

  /** An open PagerDuty incident of `payments`, stored; answers its record id. */
  function incident(): string {
    return upsertIncidentRecord(fixture.db, {
      record: buildRecord({ boundService: "payments", openedAtMs: Date.now() - 60_000 }),
      markdown: "m",
      recordSha256: "h",
      citedServices: [],
      nowMs: Date.now(),
    }).recordId;
  }

  test("the records of threats: a step at the start, a stop, and the way for the owner's commands", () => {
    const { ctx, threatEngine, threatSteps } = boot();
    expect(threatSteps).toEqual(["timer"]);
    expect(fixture.stops).toHaveLength(2);
    expect(ctx.threats).toBe(threatEngine);
  });

  test("the alerts of monitoring tools are decided on from the start, with a stop", () => {
    const { steps } = boot();
    expect(steps.n).toBe(1);
    expect(fixture.stops).toHaveLength(2);
  });

  test("until an executor is bound, a remediation, a runbook step and a live read are refused; then all three use it", async () => {
    fixture.writeToml(PAYMENTS);
    mkdirSync(join(fixture.paths.configDir, "runbooks"));
    writeFileSync(
      join(fixture.paths.configDir, "runbooks", "look.toml"),
      'name = "look"\n[[steps]]\nkind = "read"\nservice = "argocd"\ntool = "argocd_get"\nparams = { name = "pay-app" }\n',
    );
    fixture.db.run("INSERT INTO sync_state (connector_id, last_sync_at) VALUES ('sentry', ?)", [
      Date.now() - 60_000,
    ]);
    const { ctx, remediation, runbooks, live, bindIncidentExecutor } = boot();
    const ref = incident();
    const proposalId = remediation.proposals(ref).proposals[0]?.id ?? "";
    const investigation = investigateRecord(fixture.db, {
      recordId: ref,
      nowMs: Date.now(),
      serviceConfigs: ctx.serviceConfigs?.() ?? new Map(),
    }) as Investigation;
    const remediate = () => remediation.remediate({ ref, proposalId, clientId: "owner" });
    const step = () => runbooks.run({ ref, runbook: "look", step: 1, clientId: "owner" });
    const read = () => live.run({ investigation, clientId: "owner" });

    await expect(remediate()).rejects.toMatchObject({ code: "ERR_REMEDIATION_UNAVAILABLE" });
    await expect(step()).rejects.toMatchObject({ code: "ERR_RUNBOOK_UNAVAILABLE" });
    await expect(read()).rejects.toMatchObject({ code: "ERR_INVESTIGATE_LIVE_UNAVAILABLE" });

    const asked: string[] = [];
    const make: MakeExecutor = ({ clientId }) => ({
      execute: async (action) => {
        asked.push(`${clientId} ${action.type}`);
        return { status: "rejected", reason: "declined" };
      },
    });
    bindIncidentExecutor(make);
    expect(await remediate()).toMatchObject({ proposalId, status: "denied" });
    expect(await step()).toMatchObject({ runbook: "look", status: "denied" });
    await read();
    expect(asked).toEqual([
      "owner pagerduty.incident.acknowledge",
      "owner argocd.runbook.read",
      "owner sentry.investigate.read",
    ]);
  });

  test("the on-call push reads its record's top proposal from the owner's own listing", () => {
    const { topProposal, remediation, ctx, incidentEngine } = boot();
    const ref = incident();
    const top = topProposal?.(ref);
    expect(top).toMatchObject({ recordId: ref, kind: "acknowledge" });
    expect(remediation.proposals(ref).proposals.map((p) => p.id)).toContain(top?.id ?? "");
    expect(ctx.engine).toBe(incidentEngine);
    expect(ctx.db).toBe(fixture.db);
  });

  test("the service configuration is read at the call; a malformed one is unreadable for the cascade, not for the proposals", () => {
    const { ctx, remediation } = boot();
    expect(ctx.dependsOn().size).toBe(0);
    fixture.writeToml(PAYMENTS);
    expect(ctx.dependsOn().get("payments")).toEqual(["ledger"]);
    expect(ctx.serviceConfigs?.().get("payments")?.sentryProjects).toEqual(["payments-api"]);
    fixture.writeToml(MALFORMED);
    expect(() => ctx.dependsOn()).toThrow();
    expect(() => ctx.serviceConfigs?.()).toThrow();
    expect(remediation.proposals(incident()).proposals).toHaveLength(2);
  });

  test("the debt question gets the git-aware folders, those of the file and those of the command, as they are now", () => {
    const { ctx } = boot();
    expect(ctx.debt?.roots()).toEqual([]);
    const folder = (name: string): string => {
      const path = join(fixture.paths.dataDir, name);
      mkdirSync(path);
      return path;
    };
    const work = folder("work");
    const notes = folder("notes");
    const added = folder("added");
    fixture.writeToml(
      [work, notes]
        .map(
          (path, i) =>
            `[[filesystem.roots]]\npath = ${JSON.stringify(path)}\ngit_aware = ${String(i === 0)}\n`,
        )
        .join("\n"),
    );
    addRegisteredRoot(fixture.paths.configDir, added);
    expect(ctx.debt?.roots()).toEqual([
      { path: added, gitAware: true },
      { path: work, gitAware: true },
    ]);
  });
});
