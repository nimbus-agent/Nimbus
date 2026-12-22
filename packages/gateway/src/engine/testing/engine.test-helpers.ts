import type { AuditSink, ConnectorDispatcher, ConsentChannel, PlannedAction } from "../types.ts";

export type AuditRecord = Parameters<AuditSink["recordAudit"]>[0];

export function createMocks(initialApprove = true): {
  approveNext: boolean;
  consentCalls: string[];
  consent: ConsentChannel;
  auditCalls: AuditRecord[];
  audit: AuditSink;
  dispatchCalls: PlannedAction[];
  connectors: ConnectorDispatcher;
} {
  const consentCalls: string[] = [];
  const auditCalls: AuditRecord[] = [];
  const dispatchCalls: PlannedAction[] = [];
  let approveNext = initialApprove;

  const consent: ConsentChannel = {
    requestApproval(prompt: string): Promise<{ approved: boolean; answerSource: "human" }> {
      consentCalls.push(prompt);
      return Promise.resolve({ approved: approveNext, answerSource: "human" as const });
    },
  };

  const audit: AuditSink = {
    recordAudit(entry: AuditRecord): void {
      auditCalls.push(entry);
    },
  };

  const connectors: ConnectorDispatcher = {
    dispatch(action: PlannedAction): Promise<unknown> {
      dispatchCalls.push(action);
      return Promise.resolve({ done: true });
    },
  };

  return {
    get approveNext(): boolean {
      return approveNext;
    },
    set approveNext(v: boolean) {
      approveNext = v;
    },
    consentCalls,
    consent,
    auditCalls,
    audit,
    dispatchCalls,
    connectors,
  };
}
