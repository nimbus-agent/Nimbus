import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { printIndexHelp } from "./index-cmd/help.ts";
import { runRebody } from "./index-cmd/rebody.ts";
import { runReembed } from "./index-cmd/reembed.ts";
import { runRegraph } from "./index-cmd/regraph.ts";
import { runIndexHealth } from "./index-health-cmd.ts";
import { runIndexAdd, runIndexRoots } from "./index-roots.ts";

export { printIndexHelp } from "./index-cmd/help.ts";

export async function runIndexCmd(args: string[]): Promise<void> {
  const sub = args[0];
  const tail = args.slice(1);
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    printIndexHelp();
    return;
  }
  if (sub === "add") {
    await runIndexAdd(tail);
    return;
  }
  if (sub === "list" || sub === "remove") {
    runIndexRoots(sub, tail);
    return;
  }
  if (sub === "reembed") {
    await runReembed(tail);
    return;
  }
  if (sub === "rebody") {
    await runRebody(tail);
    return;
  }
  if (sub === "health") {
    await withGatewayIpc((c) => runIndexHealth(c, tail));
    return;
  }
  if (sub === "regraph") {
    await runRegraph(tail);
    return;
  }
  throw new Error(`Unknown index subcommand: ${sub}. Try: nimbus index help`);
}
