import { type ConnectorWritesDeps, makeConnectorWritesCall } from "./connector-writes-cli/deps.ts";
import { runDisable } from "./connector-writes-cli/disable.ts";
import { runEnable } from "./connector-writes-cli/enable.ts";
import { runStatus } from "./connector-writes-cli/status.ts";
import { usage, WRITES_USAGE } from "./connector-writes-cli/usage.ts";

export {
  type ConnectorWritesCallOptions,
  type ConnectorWritesDeps,
  makeConnectorWritesCall,
} from "./connector-writes-cli/deps.ts";

function defaultDeps(): ConnectorWritesDeps {
  return {
    call: makeConnectorWritesCall(),
    log: (l) => console.log(l),
    error: (l) => console.error(l),
  };
}

/** `nimbus connector writes <enable|disable|status>`: the owner's opt-in to model connector writes. */
export async function runConnectorWrites(
  args: string[],
  deps?: ConnectorWritesDeps,
): Promise<void> {
  const d = deps ?? defaultDeps();
  const verb = args[0];
  const tail = args.slice(1);
  switch (verb) {
    case "enable":
      return runEnable(d, tail);
    case "disable":
      return runDisable(d, tail);
    case "status":
      return runStatus(d, tail);
    default:
      usage(d, WRITES_USAGE);
  }
}
