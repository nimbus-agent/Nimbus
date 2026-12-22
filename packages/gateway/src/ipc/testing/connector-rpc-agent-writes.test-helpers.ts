import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";
import { listDoorApprovals } from "../../connectors/connector-writes/door-approval-store.ts";
import { CONNECTOR_WRITE_ROWS } from "../../connectors/connector-writes/index.ts";
import {
  type ConnectorWriteRow,
  previewTemplateKeys,
} from "../../connectors/connector-writes/types.ts";
import { mcpClientToolKey } from "../../connectors/lazy-mesh/tool-map.ts";
import { NULL_EGRESS_SINK } from "../../egress/egress-ledger.ts";
import { bindConsentChannel, NO_POLICY_OVERLAY, ToolExecutor } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import type { AnswerSource } from "../../engine/types.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { ModelWritesDeps } from "../connector-rpc-handlers/model-writes.ts";
import type { ConsentCoordinator } from "../consent.ts";
import { humanOnlyConsent } from "../consent.ts";
import type { ClientKind } from "../server/client-kind.ts";

type JsonSchemaInput = Parameters<typeof toStandardSchema>[0];

export class FakeConsent implements ConsentCoordinator {
  prompts: string[] = [];
  requests = 0;
  approved = true;
  source: AnswerSource = "human";
  requestConsent(_c: string, p: { prompt: string }) {
    this.requests++;
    this.prompts.push(p.prompt);
    return Promise.resolve({ approved: this.approved, answerSource: this.source });
  }
  requestConfirmedConsent(_c: string, p: { prompt: string }) {
    this.requests++;
    this.prompts.push(p.prompt);
    return Promise.resolve({ approved: this.approved, typed: "", answerSource: this.source });
  }
  rejectAllPending(): void {}
  pendingCount(): number {
    return 0;
  }
}

export type Policy = { capabilitiesDisabled: ReadonlySet<string> };
export const OPEN: Policy = { capabilitiesDisabled: new Set<string>() };

/** A listed entry; `row` makes its schema declare every input key the row's typed preview names. */
function entryOf(
  description: string,
  props: Record<string, unknown> = {},
  row?: ConnectorWriteRow,
): unknown {
  const keys = row?.preview === undefined ? [] : [...previewTemplateKeys(row.preview)];
  const declared = { ...Object.fromEntries(keys.map((k) => [k, { type: "string" }])), ...props };
  return {
    description,
    inputSchema: toStandardSchema({ type: "object", properties: declared } as JsonSchemaInput),
  };
}

/** A listing of every write row of `service`, each described by `describe(toolId)`. */
export function listingOf(
  service: string,
  describe: (toolId: string) => string = (t) => `desc ${t}`,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const r of CONNECTOR_WRITE_ROWS) {
    if (serviceOf(r.actionType) === service) {
      out[mcpClientToolKey(service, r.toolId)] = entryOf(describe(r.toolId), {}, r);
    }
  }
  return out;
}

export interface Rig {
  readonly consent: FakeConsent;
  readonly listCalls: string[];
  deps: ModelWritesDeps;
  listing: Record<string, unknown> | undefined;
  nonHuman: boolean;
}

export function dropTool(r: Rig, toolId: string): void {
  if (r.listing !== undefined)
    Reflect.deleteProperty(r.listing, mcpClientToolKey("github", toolId));
}

export async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}

export const AGENT = { door: "agent" } as const;

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupConnectorRpcAgentWritesTests() {
  let db: Database;

  let localIndex: LocalIndex;

  beforeEach(() => {
    db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    localIndex = new LocalIndex(db);
  });

  afterEach(() => db.close());

  function rig(
    over: {
      kind?: ClientKind;
      policy?: Policy | undefined;
      noExecutor?: boolean;
      service?: string;
    } = {},
  ): Rig {
    const consent = new FakeConsent();
    const r: Rig = {
      consent,
      listCalls: [],
      listing: listingOf(over.service ?? "github"),
      nonHuman: false,
      deps: undefined as never,
    };
    const wrapped = humanOnlyConsent(consent, () => {
      r.nonHuman = true;
    });
    const exec = new ToolExecutor(
      bindConsentChannel(wrapped, "c1"),
      localIndex,
      { dispatch: async () => ({}) },
      undefined,
      NULL_EGRESS_SINK,
      NO_POLICY_OVERLAY,
    );
    r.deps = {
      db,
      toolExecutor: over.noExecutor === true ? undefined : exec,
      getEnforcedPolicy: () => ("policy" in over ? over.policy : OPEN),
      now: () => 1_000,
      listServerTools: async (service: string) => {
        r.listCalls.push(service);
        return r.listing;
      },
      clientKind: over.kind ?? "cli",
      agentAnswerWasNonHuman: () => r.nonHuman,
    } as ModelWritesDeps;
    return r;
  }

  function approvedShaOf(toolId: string): string {
    const row = listDoorApprovals(db, "agent", "github").find((x) => x.toolId === toolId);
    if (row === undefined) throw new Error(`no approval for ${toolId}`);
    return row.definitionSha256;
  }

  function auditCount(): number {
    return (db.query("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;
  }

  return {
    get db() {
      return db;
    },
    get localIndex() {
      return localIndex;
    },
    rig,
    approvedShaOf,
    auditCount,
  };
}
