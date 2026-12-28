import { scanWriteToolRegistrations, type WriteToolScan } from "./connector-write-registrations.ts";

export const HEAD = `import { createWriteToolRegistrar } from "../../../shared/consent-kit.ts";
const registerWriteTool = createWriteToolRegistrar(server, { connector: "fx", scopeEnv: "E", scopeKinds: ["repo"] });
const CFG = { mutates: "fx.cfg.frobnicate", recoverable: true, scopeTargetOf: (p) => ({ kind: "repo", value: p.r }) };`;

export function scanOne(body: string): WriteToolScan {
  return scanWriteToolRegistrations([
    { rel: "connectors/fx/src/server.ts", text: `${HEAD}\n${body}\n` },
  ]);
}

export function ids(scan: WriteToolScan): string[] {
  return scan.registrations.map((r) => r.id).sort();
}

export function reasons(scan: WriteToolScan): string[] {
  return scan.violations.map((v) => v.reason);
}

/**
 * Import shapes. `status.ts` exports a POSITIONAL forwarder — `mutates` is a plain argument — so the
 * `mutates:` cross-check cannot see any of its call sites: each shape below is refused on its own.
 */
const STATUS_MODULE = `import { createWriteToolRegistrar } from "../../../shared/consent-kit.ts";
const registerWriteTool = createWriteToolRegistrar(server, FX_WRITE_SCOPE);
export function registerStatusTool(name: string, mutates: string, description: string): void {
  registerWriteTool(name, { mutates, recoverable: true }, description, schema, h);
}`;
export const STATUS_CALL = `"fx_issue_frobnicate", "fx.issue.frobnicate", "Frobnicate."`;
export const MAIL_KIT = `import type { WriteToolRegistrar } from "./consent-kit.ts";
export function registerFxMailTools(opts: { toolPrefix: string; registerWriteTool: WriteToolRegistrar }): void {
  const { toolPrefix, registerWriteTool } = opts;
  registerWriteTool(\`\${toolPrefix}_mail_frobnicate\`, { mutates: \`\${toolPrefix}.mail\`, recoverable: true }, "d", schema, h);
}`;
export const MAIL_CALLER = `import { createWriteToolRegistrar } from "../../../shared/consent-kit.ts";
import { registerFxMailTools } from "../../../shared/fx-mail-kit.ts";
const registerWriteTool = createWriteToolRegistrar(server, FX_WRITE_SCOPE);
registerFxMailTools({ toolPrefix: "fx_kita", registerWriteTool });`;

/** `connectors/fx/src/status.ts` (or `export default` in place of its `export`) plus `server.ts`. */
export function scanWithStatus(server: string, lead = "export"): WriteToolScan {
  return scanWriteToolRegistrations([
    {
      rel: "connectors/fx/src/status.ts",
      text: STATUS_MODULE.replace("export function", `${lead} function`),
    },
    { rel: "connectors/fx/src/server.ts", text: `${server}\n` },
  ]);
}
