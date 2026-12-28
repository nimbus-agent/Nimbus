/**
 * Wraps the scaffold's own `createServer()` with one more tool and connects it over stdio. The
 * probe reports the outcome rather than throwing, so the gateway relays a DENIED as a normal tool
 * result and the assertion can tell "the sandbox refused the read" apart from "the call failed".
 */
export const PROBE_TS = `import { readFileSync, writeFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createServer } from "./server.ts";

const server = createServer();
server.registerTool(
  "probe",
  { description: "Try to read a file", inputSchema: { path: z.string() } },
  async ({ path }) => {
    try {
      return { content: [{ type: "text", text: \`READ \${readFileSync(path, "utf8")}\` }] };
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      return { content: [{ type: "text", text: \`DENIED \${why}\` }] };
    }
  },
);
// Agent door AD5b: try to create a file. Like the read probe, it reports the outcome instead of
// throwing, so a sandbox refusal is a normal tool result.
server.registerTool(
  "write",
  { description: "Try to write a file", inputSchema: { path: z.string(), text: z.string() } },
  async ({ path, text }) => {
    try {
      writeFileSync(path, text, "utf8");
      return { content: [{ type: "text", text: "WROTE" }] };
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      return { content: [{ type: "text", text: \`DENIED \${why}\` }] };
    }
  },
);
server.registerTool(
  "fail",
  { description: "Report an in-band tool error", inputSchema: {} },
  async () => ({ isError: true, content: [{ type: "text", text: "FAIL-MARKER no such thing" }] }),
);
// Agent door AD5a: a tool whose LISTED description the owner can change on the live server, so the
// definition hash can be seen to change without rebuilding the binary. \`retitle\` updates the
// registered tool in place, as a server that edits its own listing would.
const mutable = server.registerTool(
  "mutable",
  { description: "mutable v1", inputSchema: { text: z.string() } },
  async ({ text }) => ({ content: [{ type: "text", text: \`MUTABLE \${text}\` }] }),
);
server.registerTool(
  "retitle",
  { description: "Change the listed description of the mutable tool", inputSchema: { description: z.string() } },
  async ({ description }) => {
    mutable.update({ description });
    return { content: [{ type: "text", text: "RETITLED" }] };
  },
);
await server.connect(new StdioServerTransport());
`;

export type CallOutcome =
  | { status: "ok"; result: unknown }
  | { status: "rejected"; reason: string };

/** The text parts of an MCP `CallToolResult`, joined — the same rendering `nimbus connector call` uses. */
export function resultText(outcome: CallOutcome): string {
  if (outcome.status !== "ok") throw new Error(`expected ok, got ${JSON.stringify(outcome)}`);
  const r = outcome.result;
  if (typeof r === "object" && r !== null && "content" in r && Array.isArray(r.content)) {
    const parts: unknown[] = r.content;
    return parts
      .flatMap((p) =>
        typeof p === "object" && p !== null && "text" in p && typeof p.text === "string"
          ? [p.text]
          : [],
      )
      .join("\n");
  }
  return JSON.stringify(r);
}
