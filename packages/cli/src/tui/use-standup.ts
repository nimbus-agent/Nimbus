/** `/standup`: asks `agents.standup` over the open connection and waits for its brief. */
import { requestAgentBrief } from "../lib/agent-brief-request.ts";
import type { Clock } from "./clock.ts";
import type { useIpc } from "./ipc-context.ts";
import type { TuiStore } from "./tui-store.ts";

const DAY_MS = 86_400_000;
const PER_SECTION = 10;

interface Deps {
  readonly store: TuiStore;
  readonly client: ReturnType<typeof useIpc>["client"];
  readonly clock: Clock;
}

/** Starts the standup of one run; its end is dispatched with that run's number. */
export function useStandup({ store, client, clock }: Deps): (runId: number) => Promise<void> {
  return async (runId) => {
    const outcome = await requestAgentBrief(client, {
      agentName: "standup",
      callParams: { sinceMs: DAY_MS, perSection: PER_SECTION },
      guard: undefined,
    }).then(
      ({ brief }) => ({ text: brief }),
      (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }),
    );
    store.dispatch({ type: "standup-done", runId, at: clock.now(), ...outcome });
  };
}
