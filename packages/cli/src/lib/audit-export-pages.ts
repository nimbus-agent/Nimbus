import type { IPCClient } from "../ipc-client/index.ts";

/** Every row of the audit log, oldest first, fetched in pages: the log does not fit one reply. */
export async function fetchAuditLog(client: Pick<IPCClient, "call">): Promise<unknown[]> {
  const all: unknown[] = [];
  let afterId = 0;
  for (;;) {
    const page = await client.call<unknown>("audit.exportAll", { afterId });
    const { rows, nextAfterId } = (page ?? {}) as { rows?: unknown; nextAfterId?: unknown };
    if (!Array.isArray(rows)) {
      throw new TypeError(
        "The running Gateway is older than this command and cannot export the whole log. Restart it: nimbus stop, then nimbus start",
      );
    }
    for (const row of rows) all.push(row);
    if (nextAfterId === null) return all;
    if (typeof nextAfterId !== "number" || nextAfterId <= afterId) {
      throw new Error("The Gateway sent a page of the audit log that does not go on.");
    }
    afterId = nextAfterId;
  }
}
