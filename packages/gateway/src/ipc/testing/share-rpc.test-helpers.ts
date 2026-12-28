import type { Database } from "bun:sqlite";
import type { ShareFile } from "../../share/share-format.ts";
import type { ShareCallCtx, ShareHttpSinkConfig } from "../share-rpc.ts";

function fakeVault() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => void m.set(k, v),
    delete: async () => {},
    listKeys: async () => [...m.keys()],
  };
}

type CtxOverrides = {
  approve?: boolean;
  httpSink?: ShareHttpSinkConfig;
  respondApproval?: (requestId: string, approved: boolean) => boolean;
  vaultSeed?: Record<string, string>;
  deliverToPeer?: (share: ShareFile, peerId: string) => Promise<boolean>;
};

export function freshCtx(db: Database, over: CtxOverrides = {}): ShareCallCtx {
  const audit: { actionType: string; hitlStatus: string }[] = [];
  const vault = fakeVault();
  for (const [k, v] of Object.entries(over.vaultSeed ?? {})) void vault.set(k, v);
  const ctx: ShareCallCtx & { audit: typeof audit } = {
    caller: { clientId: "c1", kind: "cli" },
    db,
    vault,
    label: "test-host",
    now: () => 1000,
    collectSession: async () => ({
      turns: [{ role: "user" as const, text: "ping alice@corp.com", timestamp: 1 }],
      toolCalls: [{ toolId: "t1", service: "svc", params: null, status: "ok" }],
    }),
    requestApproval: async () => over.approve ?? true,
    recordAudit: (e) => audit.push({ actionType: e.actionType, hitlStatus: e.hitlStatus }),
    respondApproval: over.respondApproval ?? (() => true),
    httpSink: over.httpSink ?? { url: "" },
    listReplayTools: async () => ({}),
    deliverToPeer: over.deliverToPeer ?? (async () => false),
    audit,
  };
  return ctx;
}
