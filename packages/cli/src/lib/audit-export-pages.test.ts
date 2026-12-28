import { expect, test } from "bun:test";

import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { fetchAuditLog } from "./audit-export-pages.ts";

test("an older gateway answers with a bare array: say so instead of writing a cut log", async () => {
  const { client } = createMockIpcClient([[{ id: 1 }]]);
  await expect(fetchAuditLog(client)).rejects.toThrow("Restart it");
});

test("a page that points back does not loop for ever", async () => {
  const { client } = createMockIpcClient([
    { rows: [{ id: 5 }], nextAfterId: 5 },
    { rows: [{ id: 5 }], nextAfterId: 5 },
  ]);
  await expect(fetchAuditLog(client)).rejects.toThrow("does not go on");
});
