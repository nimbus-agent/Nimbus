import type { Database } from "bun:sqlite";
import nacl from "tweetnacl";
import { buildShareFile, type ShareFile } from "../../share/share-format.ts";
import { encodeBase64 } from "../../util/base64.ts";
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

/** A web in which every name is public and `answer` gives the responses, and the requests it was sent. */
export function httpSinkAnswering(answer: (url: string) => Response) {
  const sent: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchFn = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    sent.push({ url: String(url), init });
    return answer(String(url));
  };
  const over: Partial<ShareCallCtx> = {
    httpSink: { url: "https://shares.example/in" },
    httpDeps: {
      lookupFn: (async () => [{ address: "93.184.216.34", family: 4 }]) as never,
      fetchFn: fetchFn as typeof fetch,
    },
  };
  return { sent, over };
}

/** A correctly signed recipe share naming `steps`. */
export function signedRecipe(steps: ReadonlyArray<{ tool: string; service: string }>): ShareFile {
  const seed = nacl.randomBytes(32);
  const kp = nacl.sign.keyPair.fromSeed(seed);
  return buildShareFile(
    {
      kind: "recipe",
      sessionId: "s-replay",
      createdAt: 1,
      expiresAt: null,
      redactionSet: [],
      origin: { label: "origin-host", pubkey: encodeBase64(kp.publicKey) },
      recipe: {
        recipeVersion: 1,
        sourceSessionId: "s-replay",
        generatedAt: 1,
        graphTraversals: [],
        steps: steps.map((s, i) => ({
          stepId: `step-${i + 1}`,
          tool: s.tool,
          service: s.service,
          params: {},
          status: "ok",
          dependsOn: [],
        })),
      },
    },
    encodeBase64(seed),
    encodeBase64(kp.publicKey),
  );
}

/** A share as `share.verify` and `share.replay` take it in `bytesB64`: its JSON bytes in base64. */
export function shareB64(share: unknown): string {
  return Buffer.from(JSON.stringify(share), "utf8").toString("base64");
}
