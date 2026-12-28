import type { Database } from "bun:sqlite";

import { DemoSeedRefusedError, fireDemoPage, seedDemoCorpus } from "../demo/seed.ts";
import type { OncallPushRuntime } from "../oncall-push/push-runtime.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";

export class DemoRpcError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "DemoRpcError";
    this.rpcCode = rpcCode;
  }
}

export type DemoRpcContext = {
  readonly db: Database;
  readonly configDir: string;
  readonly dataDir: string;
  readonly now?: () => number;
  /** The gateway's on-call push runtime — `demo.firePage` runs the page through it. */
  readonly oncallPush?: OncallPushRuntime;
};

function requireSeedParams(params: unknown): { nowMs?: number } {
  if (params === undefined) return {};
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new DemoRpcError(-32602, "ERR_INVALID_PARAMS: demo.seed takes { nowMs?: number }");
  }
  const rec = params as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 0) return {};
  if (keys.length > 1 || !("nowMs" in rec)) {
    throw new DemoRpcError(-32602, "ERR_INVALID_PARAMS: demo.seed takes { nowMs?: number }");
  }
  const { nowMs } = rec;
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs <= 0) {
    throw new DemoRpcError(-32602, "ERR_INVALID_PARAMS: demo.seed takes { nowMs?: number }");
  }
  return { nowMs };
}

async function handleDemoSeed(params: unknown, ctx: DemoRpcContext): Promise<unknown> {
  const p = requireSeedParams(params);
  const now = ctx.now ?? Date.now;
  const nowMs = p.nowMs ?? now();
  try {
    const result = await seedDemoCorpus(ctx.db, {
      configDir: ctx.configDir,
      dataDir: ctx.dataDir,
      nowMs,
    });
    // `t0` is the GATEWAY clock at the moment seeding FINISHED — the `since` edge of the window
    // `nimbus demo` then proves over. Read here rather than reusing `nowMs`, which is the
    // corpus's own time base (and is caller-supplied when `params.nowMs` is given), so nothing
    // the seeder itself did can fall inside the proof window.
    return { ...result, t0: now() };
  } catch (e) {
    if (e instanceof DemoSeedRefusedError) {
      throw new DemoRpcError(-32010, e.message);
    }
    throw e;
  }
}

/**
 * `demo.firePage` — fires the storyline's page through the SAME on-call push path a real
 * PagerDuty sync triggers (`fireDemoPage`). Takes `{}` only.
 */
async function handleFirePage(params: unknown, ctx: DemoRpcContext): Promise<unknown> {
  if (
    params !== undefined &&
    (params === null ||
      typeof params !== "object" ||
      Array.isArray(params) ||
      Object.keys(params).length > 0)
  ) {
    throw new DemoRpcError(-32602, "ERR_INVALID_PARAMS: demo.firePage takes {}");
  }
  if (ctx.oncallPush === undefined) {
    throw new DemoRpcError(
      -32010,
      "ERR_DEMO_PUSH_UNAVAILABLE: the on-call push runtime is not wired",
    );
  }
  return fireDemoPage(ctx.db, ctx.oncallPush, ctx.configDir, (ctx.now ?? Date.now)());
}

/**
 * `demo.*` — I41 clause (5). The inner, pure dispatcher: reachable from a real gateway only
 * through `tryDispatchDemoRpc` (`ipc/server/dispatchers.ts`), which claims the namespace ONLY
 * when `ctx.options.demo === true` — see that function's own doc comment for why an ordinary
 * gateway never routes here at all.
 */
export async function dispatchDemoRpc(
  method: string,
  params: unknown,
  ctx: DemoRpcContext,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<DemoRpcContext>(method, params, ctx, {
    "demo.seed": handleDemoSeed,
    "demo.firePage": handleFirePage,
  });
}
