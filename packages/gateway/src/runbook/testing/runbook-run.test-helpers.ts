import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EgressEntry } from "../../egress/egress-record.ts";
import { buildRemediationExecutor } from "../../engine/run-ask.ts";
import type { ConnectorDispatcher, PlannedAction } from "../../engine/types.ts";
import { buildRecord } from "../../incident/__fixtures__/record-builder.ts";
import type { DeploymentView } from "../../incident/incident-record-types.ts";
import { upsertIncidentRecord } from "../../incident/incident-store.ts";
import type { MakeExecutor } from "../../incident/remediation.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { ConsentCoordinator } from "../../ipc/consent.ts";
import { createRunbooks, RunbookError } from "../runbook-run.ts";

export const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
export const NOW = 5_000_000;

export const DEPLOYMENT: DeploymentView = {
  id: "deployment:d1",
  title: "Deploy",
  url: null,
  provider: "github_actions",
  environment: "prod",
  sha: SHA,
  ref: "main",
  startedAtMs: NOW - 2000,
  finishedAtMs: null,
  conclusion: "success",
  minutesBeforeOpen: 1,
  rule: "last_deployment_before_open",
};

export const ARGO_REPLY = {
  metadata: { name: "pay-app" },
  spec: { destination: { server: "https://k", namespace: "pay" } },
  status: {
    sync: { status: "Synced", revision: SHA },
    health: { status: "Healthy" },
    history: [
      { id: 7, revision: SHA, deployedAt: "2026-11-10T10:00:00Z" },
      { id: 6, revision: "b".repeat(40), deployedAt: "2026-11-09T10:00:00Z" },
    ],
  },
};

export const PAY = `
name = "pay-rollback"
[match]
services = ["payments"]
title = "latency"

[[steps]]
kind = "check"
text = "Open the dashboard"

[[steps]]
kind = "read"
service = "argocd"
tool = "argocd_get"
params = { name = "{binding.argocd_app}" }

[[steps]]
kind = "action"
tool = "argocd_app_rollback"
params = { name = "{binding.argocd_app}", id = 6 }

[[steps]]
kind = "action"
tool = "argocd_app_rollback"
params = { name = "{binding.argocd_app}", id = 6, sha = "{deploy.sha}" }
`;

export const OTHER = `
name = "checkout-only"
[match]
services = ["checkout"]
[[steps]]
kind = "check"
text = "x"
`;

export type Harness = {
  readonly svc: ReturnType<typeof createRunbooks>;
  readonly prompts: string[];
  readonly confirms: string[];
  readonly dispatched: PlannedAction[];
  readonly egress: EgressEntry[];
  readonly recordId: string;
  makes(): number;
  setAnswer(a: { approved: boolean; source?: string }): void;
};

export async function rejection(p: Promise<unknown> | (() => unknown)): Promise<RunbookError> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    if (e instanceof RunbookError) return e;
    throw e;
  }
  throw new Error("expected a RunbookError");
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRunbookRunTests() {
  let db: Database;

  let localIndex: LocalIndex;

  let dir: string;

  beforeEach(() => {
    db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    localIndex = new LocalIndex(db);
    dir = mkdtempSync(join(tmpdir(), "nimbus-rb-run-"));
    mkdirSync(join(dir, "runbooks"));
    writeFileSync(join(dir, "runbooks", "pay.toml"), PAY);
    writeFileSync(join(dir, "runbooks", "other.toml"), OTHER);
    writeFileSync(join(dir, "runbooks", "broken.toml"), "= =");
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function harness(
    opts: {
      deployment?: boolean;
      readReply?: unknown;
      throwOn?: string;
      ready?: () => boolean;
      configDir?: string | undefined;
      onPrompt?: () => Promise<void>;
    } = {},
  ): Harness {
    const prompts: string[] = [];
    const confirms: string[] = [];
    const dispatched: PlannedAction[] = [];
    const egress: EgressEntry[] = [];
    let answer: { approved: boolean; source: string } = { approved: true, source: "human" };
    let makes = 0;
    const coordinator: ConsentCoordinator = {
      requestConsent: async (_c, p) => {
        prompts.push(p.prompt);
        await opts.onPrompt?.();
        return { approved: answer.approved, answerSource: answer.source as "human" };
      },
      requestConfirmedConsent: async (_c, p) => {
        prompts.push(p.prompt);
        confirms.push(p.confirmText);
        await opts.onPrompt?.();
        return {
          approved: answer.approved,
          typed: p.confirmText,
          answerSource: answer.source as "human",
        };
      },
      rejectAllPending(): void {},
      pendingCount: () => 0,
    };
    const dispatcher: ConnectorDispatcher = {
      async dispatch(action) {
        dispatched.push(action);
        if (opts.throwOn === action.type) throw new Error("connector\u0007 exploded");
        if (action.type === "argocd.before.read") return ARGO_REPLY;
        if (action.type === "argocd.runbook.read") return opts.readReply ?? ARGO_REPLY;
        return { status: "requested" };
      },
    };
    const makeExecutor: MakeExecutor = ({ clientId, onCaptured, onNonHuman }) => {
      makes += 1;
      const wrapped: ConsentCoordinator = {
        ...coordinator,
        requestConsent: async (c, p) => {
          const a = await coordinator.requestConsent(c, p);
          if (a.approved && a.answerSource !== "human") {
            onNonHuman();
            return { approved: false, answerSource: a.answerSource };
          }
          return a;
        },
        requestConfirmedConsent: async (c, p) => {
          const a = await coordinator.requestConfirmedConsent(c, p);
          if (a.approved && a.answerSource !== "human") {
            onNonHuman();
            return { approved: false, typed: "", answerSource: a.answerSource };
          }
          return a;
        },
      };
      return buildRemediationExecutor({
        clientId,
        consentCoordinator: wrapped,
        localIndex,
        dispatcher,
        egressSink: { append: (e) => egress.push(e) },
        getTribalKbConfig: () => undefined,
        onCaptured,
      });
    };
    const base = buildRecord({ boundService: "payments", openedAtMs: NOW - 60_000 });
    const record =
      opts.deployment === true
        ? { ...base, change: { ...base.change, deployment: DEPLOYMENT } }
        : base;
    const up = upsertIncidentRecord(db, {
      record,
      markdown: "m",
      recordSha256: "h",
      citedServices: [],
      nowMs: 1,
    });
    let n = 0;
    const svc = createRunbooks({
      db,
      makeExecutor,
      configDir: () => ("configDir" in opts ? opts.configDir : dir),
      bindingsFor: () => ({ argocdApps: ["pay-app"], deployEnvironments: ["prod"] }),
      ...(opts.ready === undefined ? {} : { ready: opts.ready }),
      now: () => NOW,
      newActionId: () => `act_${String(++n).padStart(16, "0")}`,
    });
    return {
      svc,
      prompts,
      confirms,
      dispatched,
      egress,
      recordId: up.recordId,
      makes: () => makes,
      setAnswer: (a) => {
        answer = { approved: a.approved, source: a.source ?? "human" };
      },
    };
  }

  return {
    get db() {
      return db;
    },
    get dir() {
      return dir;
    },
    harness,
  };
}
