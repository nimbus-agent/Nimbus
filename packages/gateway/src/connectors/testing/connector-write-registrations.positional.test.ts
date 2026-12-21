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
  test("inside an assignment in the argument, it is a violation: the alias is not followed", () => {
    const s = scan(
      'let leaked;\nregisterCost(reg, leaked = registerWriteTool);\nleaked("fx_cost_other", {}, "d", schema, h);',
      "reg: unknown, registerWriteTool: WriteToolRegistrar",
    );
    expect(s.violations.map((v) => v.reason).join("\n")).toMatch(/used as a value/);
  });

  test("to an imported function, only that module's declaration counts, not a same-named one elsewhere", () => {
    const s = scanWriteToolRegistrations([
      {
        rel: "connectors/fx/src/server.ts",
        text: `${SERVER}registerCost(reg, registerWriteTool);\n`,
      },
      { rel: "connectors/fx/src/cost.ts", text: COST("reg: unknown, emit: unknown") },
      {
        rel: "connectors/fx/src/decoy.ts",
        text: 'import type { WriteToolRegistrar } from "../../../shared/consent-kit.ts";\nexport function registerCost(reg: unknown, decoy: WriteToolRegistrar): void {}\n',
      },
    ]);
    expect(s.violations.map((v) => v.reason).join("\n")).toMatch(/used as a value/);
  });

  test("to a function the calling file declares itself, typed as a registrar there, it is followed", () => {
    const s = scanWriteToolRegistrations([
      {
        rel: "connectors/fx/src/server.ts",
        text: `import { createWriteToolRegistrar } from "../../../shared/consent-kit.ts";
import type { WriteToolRegistrar } from "../../../shared/consent-kit.ts";
const registerWriteTool = createWriteToolRegistrar(server, { connector: "fx", scopeEnv: "E", scopeKinds: ["repo"] });
function registerLocal(reg: unknown, registerWriteTool: WriteToolRegistrar): void {
  registerWriteTool("fx_cost_local", { mutates: "fx.cost.local", recoverable: true }, "d", schema, h);
}
registerLocal(reg, registerWriteTool);
`,
      },
    ]);
    expect(s.violations).toEqual([]);
    expect(s.registrations.map((r) => r.id)).toEqual(["fx_cost_local"]);
  });
});
