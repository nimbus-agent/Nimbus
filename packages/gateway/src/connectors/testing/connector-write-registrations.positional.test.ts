// A registrar handed to a function as a positional argument (connectors 0.29.0's
// `registerAzureCostTools(reg, registerWriteTool)`): followed when the callee is declared in the scanned
// package with that parameter typed `*WriteToolRegistrar`, a violation in every other case.
import { describe, expect, test } from "bun:test";
import { scanWriteToolRegistrations } from "./connector-write-registrations.ts";

const SERVER = `import { createWriteToolRegistrar } from "../../../shared/consent-kit.ts";
import { registerCost } from "./cost.ts";
const registerWriteTool = createWriteToolRegistrar(server, { connector: "fx", scopeEnv: "E", scopeKinds: ["repo"] });
`;

const COST = (
  signature: string,
) => `import type { WriteToolRegistrar } from "../../../shared/consent-kit.ts";
export function registerCost(${signature}): void {
  registerWriteTool("fx_cost_frobnicate", { mutates: "fx.cost.frobnicate", recoverable: true }, "d", schema, h);
}
`;

function scan(call: string, signature: string) {
  return scanWriteToolRegistrations([
    { rel: "connectors/fx/src/server.ts", text: `${SERVER}${call}\n` },
    { rel: "connectors/fx/src/cost.ts", text: COST(signature) },
  ]);
}

describe("a registrar passed positionally", () => {
  test("to a function whose parameter at that position is typed as a registrar, it is followed", () => {
    const s = scan(
      "registerCost(reg, registerWriteTool);",
      "reg: unknown, registerWriteTool: WriteToolRegistrar",
    );
    expect(s.violations).toEqual([]);
    expect(s.registrations.map((r) => r.id)).toEqual(["fx_cost_frobnicate"]);
  });

  test("to a function whose parameter at that position is NOT typed as a registrar, it is a violation", () => {
    const s = scan(
      "registerCost(registerWriteTool, reg);",
      "reg: unknown, registerWriteTool: WriteToolRegistrar",
    );
    expect(s.violations.map((v) => v.reason).join("\n")).toMatch(/used as a value/);
  });

  test("to a function the package does not declare, it is a violation", () => {
    const s = scanWriteToolRegistrations([
      {
        rel: "connectors/fx/src/server.ts",
        text: `${SERVER}stranger(reg, registerWriteTool);\n`,
      },
    ]);
    expect(s.violations.map((v) => v.reason).join("\n")).toMatch(/used as a value/);
  });

  test("as a non-argument position of a nested call, it is a violation", () => {
    const s = scan(
      "registerCost(reg, wrap(registerWriteTool));",
      "reg: unknown, registerWriteTool: WriteToolRegistrar",
    );
    expect(s.violations.map((v) => v.reason).join("\n")).toMatch(/used as a value/);
  });
});
