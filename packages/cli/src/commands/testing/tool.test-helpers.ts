import type { RunToolDeps, ToolClient } from "../tool.ts";

/**
 * The owner (`ask`, answering `answer` to every prompt) and the gateway's respond method, both
 * recording what they saw. Shared by every approval-broadcast describe below.
 */
export function harness(answer: unknown = false) {
  const shown: string[] = [];
  const answered: Array<{ requestId: string; approved: boolean }> = [];
  return {
    shown,
    answered,
    ask: async (message: string) => {
      shown.push(message);
      return answer;
    },
    respond: async (requestId: string, approved: boolean) => {
      answered.push({ requestId, approved });
    },
  };
}

export function fakeDeps(over: Partial<RunToolDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const codes: number[] = [];
  const calls: Array<{ method: string; params: unknown }> = [];
  let notify: ((params: unknown) => unknown) | undefined;
  const client: ToolClient = {
    onNotification: (_m, h) => {
      notify = h;
    },
    call: async (method, params) => {
      calls.push({ method, params });
      if (method === "toolgen.create") {
        return { status: "refused", code: "ERR_TOOLGEN_DISABLED" };
      }
      if (method === "toolgen.save") {
        return { status: "refused", code: "ERR_TOOLGEN_SAVE_DISABLED" };
      }
      if (method === "toolgen.list") {
        return { tools: [] };
      }
      return { matched: true };
    },
  };
  const base: RunToolDeps = {
    runWithClient: async (fn) => fn(client),
    ask: async () => true,
    sink: { out: (s) => out.push(s), err: (s) => err.push(s) },
    setExitCode: (c) => codes.push(c),
    isInteractiveTty: () => true,
    ...over,
  };
  return { out, err, codes, calls, notifier: () => notify, d: base };
}
