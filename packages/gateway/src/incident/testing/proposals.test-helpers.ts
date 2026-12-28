import type { Database } from "bun:sqlite";
import { REMEDIATION_CATALOG } from "../../connectors/connector-writes/remediation-catalog.ts";
import { buildRecord } from "../__fixtures__/record-builder.ts";
import type { DeploymentView, IncidentRecordV1 } from "../incident-record-types.ts";
import type { ProposalReversibility } from "../proposal-store.ts";
import type { DeriveInput } from "../proposals.ts";

export function must<T>(x: T | undefined): T {
  if (x === undefined) throw new Error("expected a value");
  return x;
}

export const NOW = 10_000_000;
export const OPENED = NOW - 10 * 60_000;
export const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

const DEPLOYMENT: DeploymentView = {
  id: "deployment:d1",
  title: "Deploy",
  url: null,
  provider: "github_actions",
  environment: "prod",
  sha: SHA,
  ref: "main",
  startedAtMs: OPENED - 5 * 60_000,
  finishedAtMs: null,
  conclusion: "success",
  minutesBeforeOpen: 5,
  rule: "last_deployment_before_open",
};

export function record(
  over: Partial<IncidentRecordV1> = {},
  boundService: string | null = "payments",
) {
  const base = buildRecord({ boundService, openedAtMs: OPENED });
  return { ...base, ...over } as IncidentRecordV1;
}
export const withDeploy = (): IncidentRecordV1 => {
  const r = record();
  return { ...r, change: { ...r.change, deployment: DEPLOYMENT } };
};

const REV: Record<string, ProposalReversibility> = {
  argocd_app_rollback: "reversible",
  pd_incident_acknowledge: "irreversible",
  pd_incident_resolve: "irreversible",
  jira_ops_alert_acknowledge: "irreversible",
  jira_ops_alert_close: "irreversible",
  aws_ec2_instance_stop: "reversible",
};

export function input(r: IncidentRecordV1, over: Partial<DeriveInput> = {}): DeriveInput {
  return {
    recordId: "inc_0123456789abcdef",
    record: r,
    bindings: { argocdApps: ["pay-app"], deployEnvironments: ["prod"] },
    dependsOn: new Map(),
    nowMs: NOW,
    catalog: REMEDIATION_CATALOG,
    reversibilityOf: (t) => REV[t] ?? "unknown",
    ...over,
  };
}

export function putApp(d: Database, name: string, history: unknown): void {
  d.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
     VALUES (?, 'argocd', 'application', ?, ?, 1, ?, 1)`,
    [`argocd:${name}`, name, name, JSON.stringify({ name, history })],
  );
}
