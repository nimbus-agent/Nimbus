import { describe, expect, test } from "bun:test";
import {
  ids,
  MAIL_CALLER,
  MAIL_KIT,
  reasons,
  STATUS_CALL,
  scanOne,
  scanWithStatus,
} from "./connector-write-registrations.test-helpers.ts";
import { scanWriteToolRegistrations, type WriteToolScan } from "./connector-write-registrations.ts";

/** A kit whose registration sits in an inner function with a `toolPrefix` parameter of its own. */
const SHADOWING_KIT = `import type { WriteToolRegistrar } from "./consent-kit.ts";
export function registerFxMailTools(opts: { toolPrefix: string; registerWriteTool: WriteToolRegistrar }): void {
  const { toolPrefix, registerWriteTool } = opts;
  function inner(toolPrefix: string): void {
    registerWriteTool(\`\${toolPrefix}_mail_frobnicate\`, { mutates: \`\${toolPrefix}.mail\`, recoverable: true }, "d", schema, h);
  }
  inner(pick());
}`;

/** A caller handing the kit its `toolPrefix` by shorthand, from inside `wrap`. */
function shorthandCaller(wrap: (call: string) => string): string {
  return `import { createWriteToolRegistrar } from "../../../shared/consent-kit.ts";
import { registerFxMailTools } from "../../../shared/fx-mail-kit.ts";
const registerWriteTool = createWriteToolRegistrar(server, FX_WRITE_SCOPE);
const toolPrefix = "fx_kitb";
${wrap("registerFxMailTools({ toolPrefix, registerWriteTool });")}
`;
}

describe("scanWriteToolRegistrations — reads every identifier through the binding its use sees", () => {
  const REBOUND = (what: string): RegExp =>
    new RegExp(`${what} is bound more than once where it is used`);
  const cases: ReadonlyArray<readonly [string, () => WriteToolScan, RegExp]> = [
    [
      "a string constant a parameter shadows",
      () =>
        scanOne(
          `const ID = "fx_frobnicate";\nexport function reg(kind: string, ID: string): void {\n  registerWriteTool(ID, CFG, "d", schema, h);\n}`,
        ),
      REBOUND("write-tool id `ID`"),
    ],
    [
      "a template's constant a parameter shadows",
      () =>
        scanOne(
          `const PREFIX = "fx_frobnicate";\nexport function reg(kind: string, PREFIX: string): void {\n  registerWriteTool(\`\${PREFIX}_x\`, CFG, "d", schema, h);\n}`,
        ),
      REBOUND("template id substitution `PREFIX`"),
    ],
    [
      "a string constant an uninitialised declaration shadows",
      () =>
        scanOne(
          `const ID = "fx_frobnicate";\nexport function reg(): void {\n  let ID: string;\n  ID = pick();\n  registerWriteTool(ID, CFG, "d", schema, h);\n}`,
        ),
      REBOUND("write-tool id `ID`"),
    ],
    [
      "a string constant a catch binding shadows",
      () =>
        scanOne(
          `const ID = "fx_frobnicate";\nexport function reg(): void {\n  try {\n    boom();\n  } catch (ID) {\n    registerWriteTool(ID, CFG, "d", schema, h);\n  }\n}`,
        ),
      REBOUND("write-tool id `ID`"),
    ],
    [
      "a `let` holding a string, which can be reassigned",
      () =>
        scanOne(
          `let ID = "fx_frobnicate";\nID = pick();\nregisterWriteTool(ID, CFG, "d", schema, h);`,
        ),
      /write-tool id `ID` resolves to no constant/,
    ],
    [
      "a loop variable a nested loop rebinds",
      () =>
        scanOne(
          `const A = [{ action: "frobnicate" }];\nconst B = [{ action: "defrobnicate" }];\nfor (const { action } of A) {\n  for (const { action } of B) {\n    registerWriteTool(\`fx_\${action}\`, CFG, "d", schema, h);\n  }\n}`,
        ),
      REBOUND("template id substitution `action`"),
    ],
    [
      "a loop variable a declaration in the loop rebinds",
      () =>
        scanOne(
          `const A = [{ action: "frobnicate" }];\nfor (const { action } of A) {\n  const action = pick();\n  registerWriteTool(\`fx_\${action}\`, CFG, "d", schema, h);\n}`,
        ),
      REBOUND("template id substitution `action`"),
    ],
    [
      "a loop variable an inner arrow's parameter rebinds",
      () =>
        scanOne(
          `const A = [{ action: "frobnicate" }];\nfor (const { action } of A) {\n  [pick()].forEach((action) => registerWriteTool(\`fx_\${action}\`, CFG, "d", schema, h));\n}`,
        ),
      REBOUND("template id substitution `action`"),
    ],
    [
      "a forwarder's parameter a nested block rebinds",
      () =>
        scanOne(
          `function fwd(name: string): void {\n  {\n    const name = "fx_inner_frobnicate";\n    registerWriteTool(name, CFG, "d", schema, h);\n  }\n}\nfwd("fx_outer_frobnicate");`,
        ),
      REBOUND("write-tool id `name`"),
    ],
    [
      "a kit option an inner function's parameter rebinds",
      () =>
        scanWriteToolRegistrations([
          { rel: "shared/fx-mail-kit.ts", text: SHADOWING_KIT },
          { rel: "connectors/fx-a/src/tools.ts", text: `${MAIL_CALLER}\n` },
        ]),
      REBOUND("template id substitution `toolPrefix`"),
    ],
    [
      "a kit caller's shorthand naming a constant a parameter shadows",
      () =>
        scanWriteToolRegistrations([
          { rel: "shared/fx-mail-kit.ts", text: MAIL_KIT },
          {
            rel: "connectors/fx-b/src/tools.ts",
            text: shorthandCaller(
              (call) => `export function wire(toolPrefix: string): void {\n  ${call}\n}`,
            ),
          },
        ]),
      /template id substitution `toolPrefix` resolves to no constant/,
    ],
  ];
  for (const [what, scan, reason] of cases) {
    test(`refuses ${what}`, () => {
      const result = scan();
      const r = reasons(result);
      expect(
        r.some((x) => reason.test(x)),
        r.join("\n"),
      ).toBe(true);
      expect(ids(result)).toEqual([]);
    });
  }

  const resolved: ReadonlyArray<readonly [string, () => WriteToolScan, readonly string[]]> = [
    [
      "a string constant, whatever another function declares under its name",
      () =>
        scanOne(
          `const ID = "fx_frobnicate";\nexport function other(): string {\n  const ID = "fx_defrobnicate";\n  return ID;\n}\nregisterWriteTool(ID, CFG, "d", schema, h);`,
        ),
      ["fx_frobnicate"],
    ],
    [
      "a loop variable, beside a module constant of its name",
      () =>
        scanOne(
          `const action = "fx_unused";\nconst A = [{ action: "frobnicate" }];\nfor (const { action } of A) {\n  registerWriteTool(\`fx_\${action}\`, CFG, "d", schema, h);\n}`,
        ),
      ["fx_frobnicate"],
    ],
    [
      "sibling loops reusing a variable name",
      () =>
        scanOne(
          `const A = [{ action: "frobnicate" }];\nconst B = [{ action: "frobnicate" }];\nexport function reg(): void {\n  for (const { action } of A) registerWriteTool(\`fx_a_\${action}\`, CFG, "d", schema, h);\n  for (const { action } of B) registerWriteTool(\`fx_b_\${action}\`, CFG, "d", schema, h);\n}`,
        ),
      ["fx_a_frobnicate", "fx_b_frobnicate"],
    ],
    [
      "a forwarder's parameter, beside a module constant of its name",
      () =>
        scanOne(
          `const name = "fx_unused";\nfunction fwd(name: string): void {\n  registerWriteTool(name, CFG, "d", schema, h);\n}\nfwd("fx_fwd_frobnicate");`,
        ),
      ["fx_fwd_frobnicate"],
    ],
    [
      "a kit caller's shorthand naming a module constant",
      () =>
        scanWriteToolRegistrations([
          { rel: "shared/fx-mail-kit.ts", text: MAIL_KIT },
          { rel: "connectors/fx-b/src/tools.ts", text: shorthandCaller((call) => call) },
        ]),
      ["fx_kitb_mail_frobnicate"],
    ],
  ];
  for (const [what, scan, expected] of resolved) {
    test(`resolves ${what}`, () => {
      const result = scan();
      expect(result.violations).toEqual([]);
      expect(ids(result)).toEqual([...expected].sort());
    });
  }
});

describe("scanWriteToolRegistrations — and stays quiet where nothing can reach a registrar", () => {
  const USED = `import { registerStatusTool } from "./status.ts";\nregisterStatusTool(${STATUS_CALL});`;
  const clean: ReadonlyArray<readonly [string, string]> = [
    ["another package's namespace, used as a value", `import * as z from "zod";\ninstall(z);`],
    [
      "a type-only import of the consent kit",
      `let r: import("../../../shared/consent-kit.ts").WriteToolRegistrar;`,
    ],
    ["a `typeof import(...)`", `type Status = typeof import("./status.ts");`],
    [
      "a side-effect dynamic import",
      `export async function f() {\n  await import("./status.ts");\n}`,
    ],
    [
      "another package's dynamic import, destructured",
      `export async function f() {\n  const { parquetMetadataAsync } = await import("hyparquet");\n}`,
    ],
    ["a registrar's name inside prose", `const msg = "registerStatusTool failed";`],
    [
      "a quoted registrar name inside a larger string",
      `const msg = 'call "registerStatusTool" first';`,
    ],
  ];
  for (const [what, extra] of clean) {
    test(what, () => {
      const scan = scanWithStatus(`${USED}\n${extra}`);
      expect(scan.violations).toEqual([]);
      expect(ids(scan)).toEqual(["fx_issue_frobnicate"]);
    });
  }

  test("a dynamic import of an unresolvable module, read only as `m.member`, is followed", () => {
    const scan = scanWithStatus(
      `export async function f(spec: string) {\n  const m = await import(spec);\n  m.registerStatusTool(${STATUS_CALL});\n}`,
    );
    expect(scan.violations).toEqual([]);
    expect(ids(scan)).toEqual(["fx_issue_frobnicate"]);
  });
});
