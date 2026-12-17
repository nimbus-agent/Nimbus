import { describe, expect, test } from "bun:test";
import {
  type PackageSource,
  scanWriteToolRegistrations,
  type WriteToolScan,
} from "./connector-write-registrations.ts";

/**
 * A write config (`WriteToolConfig`, carrying `mutates:`) declared in one file and passed to
 * `registerWriteTool` in another — the shape connectors 0.25.0's four triage tools use. The scan
 * follows it only through one unaliased named import of an exported top-level const.
 */
const TOOLS = "connectors/fx/src/tools.ts";
const TRIAGE = "connectors/fx/src/triage.ts";

const REGISTRAR = `import { createWriteToolRegistrar } from "../../../shared/consent-kit.ts";
const registerWriteTool = createWriteToolRegistrar(server, { connector: "fx", scopeEnv: "E", scopeKinds: ["repo"] });`;

const EXPORTED_CONFIG = `import type { WriteToolConfig } from "../../../shared/consent-kit.ts";
export const triageConfig: WriteToolConfig<TriageArgs> = {
  mutates: "fx.finding.triage",
  recoverable: true,
};`;

function scan(tools: string, triage: string = EXPORTED_CONFIG): WriteToolScan {
  const sources: PackageSource[] = [
    { rel: TOOLS, text: `${tools}\n` },
    { rel: TRIAGE, text: `${triage}\n` },
  ];
  return scanWriteToolRegistrations(sources);
}

const UNCONSUMED = /no recognised registration consumes/;

function unconsumedIn(s: WriteToolScan, file: string): number {
  return s.violations.filter((v) => v.file === file && UNCONSUMED.test(v.reason)).length;
}

describe("the write scan follows a write config imported by name", () => {
  test("an exported const imported by name and passed to registerWriteTool is consumed", () => {
    const s = scan(`import { triageConfig } from "./triage.ts";
${REGISTRAR}
registerWriteTool("fx_finding_triage", triageConfig, "d", schema, h);`);
    expect(s.violations).toEqual([]);
    expect(s.registrations.map((r) => r.id)).toEqual(["fx_finding_triage"]);
  });

  test("an import specifier without the extension resolves the same file", () => {
    const s = scan(`import { triageConfig } from "./triage";
${REGISTRAR}
registerWriteTool("fx_finding_triage", triageConfig, "d", schema, h);`);
    expect(s.violations).toEqual([]);
  });

  const refused: ReadonlyArray<readonly [string, string, string?]> = [
    [
      "an aliased import",
      `import { triageConfig as cfg } from "./triage.ts";
${REGISTRAR}
registerWriteTool("fx_finding_triage", cfg, "d", schema, h);`,
    ],
    [
      "a namespace import",
      `import * as triage from "./triage.ts";
${REGISTRAR}
registerWriteTool("fx_finding_triage", triage.triageConfig, "d", schema, h);`,
    ],
    [
      "a default import",
      `import triageConfig from "./triage.ts";
${REGISTRAR}
registerWriteTool("fx_finding_triage", triageConfig, "d", schema, h);`,
      `const triageConfig = { mutates: "fx.finding.triage", recoverable: true };
export default triageConfig;`,
    ],
    [
      "a const imported but never passed",
      `import { triageConfig } from "./triage.ts";
${REGISTRAR}
void triageConfig;
registerWriteTool("fx_finding_triage", { mutates: "fx.other", recoverable: true }, "d", schema, h);`,
    ],
    [
      "a const declared twice in its module",
      `import { triageConfig } from "./triage.ts";
${REGISTRAR}
registerWriteTool("fx_finding_triage", triageConfig, "d", schema, h);`,
      `${EXPORTED_CONFIG}
function inner(): void {
  const triageConfig = { mutates: "fx.finding.shadow", recoverable: true };
  use(triageConfig);
}`,
    ],
    [
      "a const that is not exported",
      `import { triageConfig } from "./triage.ts";
${REGISTRAR}
registerWriteTool("fx_finding_triage", triageConfig, "d", schema, h);`,
      `const triageConfig = { mutates: "fx.finding.triage", recoverable: true };`,
    ],
    [
      "an import the registering call cannot see (shadowed by a local of the same name)",
      `import { triageConfig } from "./triage.ts";
${REGISTRAR}
function register(): void {
  const triageConfig = pick();
  registerWriteTool("fx_finding_triage", triageConfig, "d", schema, h);
}`,
    ],
    [
      "an imported const passed to something that is not a registration",
      `import { triageConfig } from "./triage.ts";
${REGISTRAR}
somethingElse(triageConfig);
registerWriteTool("fx_finding_triage", { mutates: "fx.other", recoverable: true }, "d", schema, h);`,
    ],
  ];
  test("a value in a ternary is passed; the same name as an object key is not", () => {
    const ternary = scan(`import { triageConfig } from "./triage.ts";
${REGISTRAR}
registerWriteTool("fx_finding_triage", flag ? triageConfig : other, "d", schema, h);`);
    expect(ternary.violations).toEqual([]);
    const key = scan(`import { triageConfig } from "./triage.ts";
${REGISTRAR}
registerWriteTool("fx_finding_triage", { triageConfig: 1, mutates: "fx.k" }, "d", schema, h);`);
    expect(unconsumedIn(key, TRIAGE)).toBe(1);
    // The `, name:` branch: a key after another property.
    const laterKey = scan(`import { triageConfig } from "./triage.ts";
${REGISTRAR}
registerWriteTool("fx_finding_triage", { mutates: "fx.k", triageConfig: 1 }, "d", schema, h);`);
    expect(unconsumedIn(laterKey, TRIAGE)).toBe(1);
  });

  test("a same-file const named only as an object key is not passed either", () => {
    const s = scan(`${REGISTRAR}
const KEYCFG = { mutates: "fx.key.frobnicate", recoverable: true };
registerWriteTool("fx_key", { KEYCFG: 1, mutates: "fx.key" }, "d", schema, h);`);
    expect(unconsumedIn(s, TOOLS)).toBe(1);
    // The `, name:` branch: a key after another property.
    const later = scan(`${REGISTRAR}
const KEYCFG = { mutates: "fx.key.frobnicate", recoverable: true };
registerWriteTool("fx_key", { mutates: "fx.key", KEYCFG: 1 }, "d", schema, h);`);
    expect(unconsumedIn(later, TOOLS)).toBe(1);
    const passed = scan(`${REGISTRAR}
const KEYCFG = { mutates: "fx.key.frobnicate", recoverable: true };
registerWriteTool("fx_key", KEYCFG, "d", schema, h);`);
    expect(unconsumedIn(passed, TOOLS)).toBe(0);
  });

  for (const [what, tools, triage] of refused) {
    test(`${what} still leaves the write config unconsumed`, () => {
      const s = scan(tools, triage);
      expect(unconsumedIn(s, TRIAGE)).toBeGreaterThanOrEqual(1);
    });
  }
});
