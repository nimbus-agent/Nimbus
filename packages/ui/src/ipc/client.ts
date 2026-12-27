import { auditMethods } from "./client/audit-methods";
import { automationMethods } from "./client/automation-methods";
import type { NimbusIpcClient } from "./client/client-types";
import { coreMethods } from "./client/core-methods";
import { dataMethods } from "./client/data-methods";
import { llmMethods } from "./client/llm-methods";
import { proposalMethods } from "./client/proposal-methods";
import { statusMethods } from "./client/status-methods";
import { watcherMethods } from "./client/watcher-methods";

export type { NimbusIpcClient } from "./client/client-types";
export { isSensitiveKeyName, redactSensitiveSubstrings } from "./redact";

let singleton: NimbusIpcClient | null = null;

export function createIpcClient(): NimbusIpcClient {
  if (singleton) return singleton;

  const client: NimbusIpcClient = {
    ...coreMethods,
    ...statusMethods,
    ...llmMethods,
    ...auditMethods,
    ...dataMethods,
    ...proposalMethods,
    ...watcherMethods,
    ...automationMethods,
  };
  singleton = client;
  return client;
}

export function __resetIpcClientForTests(): void {
  singleton = null;
}
