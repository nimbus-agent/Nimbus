/**
 * The fixture extension's entry: the scaffold's server plus `__nimbus_sync`. It returns the three
 * items the bundled connector indexed, under the SAME external ids, with titles that carry the
 * cursor it was handed and a digest of its credential env var (never the value). The cursor is
 * echoed back, so the stored one stays byte-identical.
 */
export const ENTRY_TS = `import { createHash } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createServer } from "./server.ts";

const marker = createHash("sha256")
  .update(process.env.FIXTUREWISE_TOKEN ?? "<unset>")
  .digest("hex")
  .slice(0, 16);

const server = createServer();
server.registerTool(
  "__nimbus_sync",
  {
    description: "sync v1",
    inputSchema: {
      cursor: z.string().nullable(),
      depth: z.string(),
      historyFloorMs: z.number().optional(),
    },
  },
  async ({ cursor }) => {
    const seen = cursor ?? "<none>";
    const now = Date.now();
    const item = (type: string, externalId: string) => ({
      type,
      externalId,
      title: "migrated " + externalId + " " + marker + " from " + seen,
      modifiedAt: now,
      metadata: {},
    });
    const page = {
      status: "ok",
      items: [item("highlight", "101"), item("highlight", "102"), item("book", "book/7")],
      cursor,
      hasMore: false,
    };
    return { content: [{ type: "text", text: JSON.stringify(page) }] };
  },
);
await server.connect(new StdioServerTransport());
`;

export const MANIFEST_EXTRA = {
  name: "Fixturewise",
  permissions: { network: [], filesystem: { read: [], write: [] } },
  credentials: { token: { env: "FIXTUREWISE_TOKEN" } },
  sync: { contract: "1", intervalSeconds: 3600, itemTypes: ["highlight", "book"] },
};

export type RowView = { id: string; state: string; error: string | null; [k: string]: unknown };
export type StatusRow = {
  serviceId: string;
  status: string;
  nextSyncAt: number | null;
  healthState: string;
  [k: string]: unknown;
};
/** The scheduler's `SKIP_HEALTH_STATES`: a service in one is never dispatched by a tick. */
export const HEALTH_SKIPPED: ReadonlySet<string> = new Set([
  "rate_limited",
  "unauthenticated",
  "paused",
]);
export type IndexedItem = { id?: unknown; externalId?: unknown; name?: unknown; title?: unknown };
