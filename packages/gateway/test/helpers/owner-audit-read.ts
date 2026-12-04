import net from "node:net";

type Reply = { id?: unknown; result?: unknown; error?: unknown };

/**
 * Read the newest audit rows the way an owner surface does (I63): a connection of its own that
 * declares `cli` before `audit.list`. The e2e tests' other connections keep the kinds their own
 * assertions depend on, and an undeclared one would be served only until step 2 refuses it.
 *
 * NDJSON over the gateway's socket, which on Windows is a named pipe `net` connects to the same way.
 * The connection is closed whatever happens. `T` is the caller's row shape; it is not checked.
 */
export async function readAuditAsOwner<T = unknown>(
  socketPath: string,
  limit: number,
): Promise<T[]> {
  const sock = net.createConnection(socketPath);
  try {
    await new Promise<void>((resolve, reject) => {
      sock.once("connect", () => resolve());
      sock.once("error", reject);
    });
    const replies = replyReader(sock);
    await call(sock, replies, 1, "session.declareKind", { kind: "cli" });
    const rows = await call(sock, replies, 2, "audit.list", { limit });
    if (!Array.isArray(rows)) throw new Error("audit.list: the result is not an array");
    return rows as T[];
  } finally {
    sock.destroy();
  }
}

/** Waits for the reply with a given id; notifications and other ids are skipped. */
function replyReader(sock: net.Socket): (id: number) => Promise<Reply> {
  const waiting = new Map<number, (r: Reply) => void>();
  let buffer = "";
  const failAll = (message: string): void => {
    for (const [id, settle] of waiting) settle({ id, error: { message } });
    waiting.clear();
  };
  // One decoder for the socket: a multibyte character split across two chunks stays whole.
  sock.setEncoding("utf8");
  sock.on("data", (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (line === "") continue;
      let reply: Reply;
      try {
        reply = JSON.parse(line) as Reply;
      } catch {
        // A malformed line fails the pending calls; it never throws out of the data handler.
        failAll("malformed reply line");
        continue;
      }
      const settle = typeof reply.id === "number" ? waiting.get(reply.id) : undefined;
      if (settle === undefined || typeof reply.id !== "number") continue;
      waiting.delete(reply.id);
      settle(reply);
    }
  });
  sock.on("close", () => failAll("socket closed"));
  sock.on("error", (e: Error) => failAll(`socket error: ${e.message}`));
  return (id) => new Promise<Reply>((resolve) => waiting.set(id, resolve));
}

async function call(
  sock: net.Socket,
  replies: (id: number) => Promise<Reply>,
  id: number,
  method: string,
  params: unknown,
): Promise<unknown> {
  const reply = replies(id);
  sock.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  const r = await reply;
  if (r.error !== undefined) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
  return r.result;
}
