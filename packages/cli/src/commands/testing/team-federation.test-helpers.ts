import type { TeamClient, TeamRpcClient } from "../team.ts";

export function fakeClient(result: unknown = { ok: true }): {
  client: TeamRpcClient;
  calls: Array<{ method: string; params: unknown }>;
} {
  const calls: Array<{ method: string; params: unknown }> = [];
  const client: TeamRpcClient = {
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      return result as never;
    },
  };
  return { client, calls };
}

export function throwingClient(): TeamRpcClient {
  return {
    call: async () => {
      throw new Error("rpc down");
    },
  };
}

/** A full {@link TeamClient} (call + lifecycle + notifications) recording its interactions, so the
 *  connect → dispatch → disconnect orchestration and the consent-listener registration are testable
 *  without a live gateway. */
export function fakeTeamClient(result: unknown = { ok: true }): {
  client: TeamClient;
  calls: Array<{ method: string; params: unknown }>;
  notifications: Array<{ method: string; handler: (params: unknown) => void }>;
  connects: number;
  disconnects: number;
  /** `lose` is the gateway going away. */
  state: { connects: number; disconnects: number; lose: () => void };
} {
  const calls: Array<{ method: string; params: unknown }> = [];
  const notifications: Array<{ method: string; handler: (params: unknown) => void }> = [];
  const state = { connects: 0, disconnects: 0, lose: () => {} };
  const client: TeamClient = {
    call: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      return result as never;
    },
    connect: async () => {
      state.connects += 1;
    },
    disconnect: async () => {
      state.disconnects += 1;
    },
    onNotification: (method, handler) => {
      notifications.push({ method, handler });
    },
    onClose: (handler) => {
      state.lose = () => handler(new Error("closed"));
    },
  };
  return {
    client,
    calls,
    notifications,
    get connects() {
      return state.connects;
    },
    get disconnects() {
      return state.disconnects;
    },
    state,
  };
}
