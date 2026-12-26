import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { takeJsonFlag } from "../lib/json-flag.ts";
import { getCliPlatformPaths } from "../paths.ts";

const USAGE =
  "Usage: nimbus session list | clear [sessionId] | recall <sessionId> <query> | title <sessionId> [title…] | pin <sessionId> | unpin <sessionId> [--json]";

function requireSessionId(args: string[], usage: string): string {
  const sessionId = args[1]?.trim() ?? "";
  if (sessionId === "") throw new Error(`Usage: ${usage}`);
  return sessionId;
}

export async function runSession(argv: string[]): Promise<void> {
  const { args } = takeJsonFlag(argv);
  const sub = args[0]?.trim() ?? "";
  const paths = getCliPlatformPaths();
  const state = await readGatewayState(paths);
  if (state === undefined) {
    throw new Error(gatewayNotRunningMessage(paths.demo === true));
  }

  const client = new ProvingIpcClient(state.socketPath);
  await client.connect();

  try {
    if (sub === "list" || sub === "") {
      const out = await client.call<{ sessions: unknown }>("session.list", {});
      console.log(JSON.stringify(out, undefined, 2));
      return;
    }
    if (sub === "clear") {
      const sid = args[1]?.trim();
      const out = await client.call(
        "session.clear",
        sid === undefined || sid === "" ? {} : { sessionId: sid },
      );
      console.log(JSON.stringify(out, undefined, 2));
      return;
    }
    if (sub === "recall") {
      const sessionId = args[1]?.trim() ?? "";
      const query = args.slice(2).join(" ").trim();
      if (sessionId === "" || query === "") {
        throw new Error("Usage: nimbus session recall <sessionId> <query>");
      }
      const out = await client.call("session.recall", { sessionId, query, topK: 8 });
      console.log(JSON.stringify(out, undefined, 2));
      return;
    }
    if (sub === "title") {
      const sessionId = requireSessionId(args, "nimbus session title <sessionId> [title…]");
      const title = args.slice(2).join(" ").trim();
      // The labels are served only to a declared owner kind (I63), so declare first.
      await declareCliClientKind(client);
      const out = await client.call("session.setTitle", {
        sessionId,
        title: title === "" ? null : title,
      });
      console.log(JSON.stringify(out, undefined, 2));
      return;
    }
    if (sub === "pin" || sub === "unpin") {
      const sessionId = requireSessionId(args, `nimbus session ${sub} <sessionId>`);
      await declareCliClientKind(client);
      const out = await client.call("session.setPinned", { sessionId, pinned: sub === "pin" });
      console.log(JSON.stringify(out, undefined, 2));
      return;
    }
    throw new Error(USAGE);
  } finally {
    await client.disconnect();
  }
}
