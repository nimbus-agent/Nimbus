import { Database } from "bun:sqlite";
import type { NimbusFleetJobToml } from "../../config/fleet-toml.ts";
import type { FleetInvokerDeps } from "../fleet-invoker.ts";
import { createFleetRemoteBudget } from "../fleet-synthesis-router.ts";

/**
 * Deliberately WIDER than `FleetDispatch`: a test double should not have to name the production
 * context type to stand in for it. That it is assignable at all is itself part of what this file
 * checks — the seam typechecks with no assertion on either side.
 */
type FleetInvokerTestDispatch = (
  method: string,
  params: unknown,
  ctx: {
    notify: (m: string, p: unknown) => void;
    caller?: { clientId: string; kind: string };
    sweep?: boolean;
  },
) => Promise<unknown>;

export function deps(dispatch: FleetInvokerTestDispatch): FleetInvokerDeps {
  return {
    db: new Database(":memory:"),
    router: undefined,
    budget: createFleetRemoteBudget(false, 0),
    timeoutMs: 50,
    dispatch,
  };
}

export const JOB: NimbusFleetJobToml = {
  name: "j",
  agent: "catchup",
  intervalSeconds: 1,
  params: {},
  digestMinDelta: 1,
  sweep: null,
};
