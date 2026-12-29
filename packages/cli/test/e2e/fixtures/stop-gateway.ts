/**
 * A stand-in for a gateway in `stop.e2e.test.ts`: a process of its own, so the CLI's checks of the recorded pid and
 * its wait for the exit are real. `node:net`, because no part of the gateway may be imported here.
 *
 * argv: <gateway.json to write> <socket> <mode>. `busy` refuses `gateway.stop` while "Terraform apply" runs and ends
 * itself on `force`; `older` knows no such method, as gateways before it.
 */
import { writeFileSync } from "node:fs";
import net from "node:net";

const [statePath, socketPath, mode] = process.argv.slice(2);
if (statePath === undefined || socketPath === undefined || mode === undefined) process.exit(9);

const changes = [{ what: "Terraform apply", startedAt: Date.now() }];

function answer(method: string, params: { pid?: unknown; force?: unknown }): object {
  if (method !== "gateway.stop") return { result: { ok: true } };
  if (mode === "older") return { error: { code: -32601, message: "Method not found" } };
  if (params.pid !== process.pid) return { error: { code: -32602, message: "wrong pid" } };
  if (params.force !== true) return { result: { stopping: false, changes } };
  setTimeout(() => process.exit(0), 300);
  return { result: { stopping: true, changes } };
}

net
  .createServer((socket) => {
    let pending = "";
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      const lines = (pending + chunk.toString("utf8")).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines.filter((l) => l.trim() !== "")) {
        const { id, method, params } = JSON.parse(line) as {
          id: unknown;
          method: string;
          params?: Record<string, unknown>;
        };
        socket.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, ...answer(method, params ?? {}) })}\n`,
        );
      }
    });
  })
  .listen(socketPath, () => {
    writeFileSync(statePath, JSON.stringify({ pid: process.pid, socketPath }));
    process.stdout.write("ready\n");
  });
