import { describe, expect, test } from "bun:test";
import { HEAD, ids, reasons } from "./connector-write-registrations.test-helpers.ts";
import {
  type PackageSource,
  scanWriteToolRegistrations,
  type WriteToolScan,
} from "./connector-write-registrations.ts";

/**
 * A loop's table is read only through the ONE binding of its name the loop can see. `DECOY` is
 * another connector's same-named table, scanned first — exactly where a lookup by name across files
 * lands — so a scan that looked there would derive `fx_list` from it and report nothing.
 */
const DECOY: PackageSource = {
  rel: "connectors/fx-aa-decoy/src/server.ts",
  text: `const ACTIONS = [{ action: "list" }];\n`,
};
const LOOP = `for (const { action } of ACTIONS) {
  registerWriteTool(\`fx_\${action}\`, CFG, "d", schema, h);
}`;

/** `DECOY`, then `others`, then `connectors/fx/src/server.ts` holding `server`. */
function scanLoop(server: string, ...others: PackageSource[]): WriteToolScan {
  return scanWriteToolRegistrations([
    DECOY,
    ...others,
    { rel: "connectors/fx/src/server.ts", text: `${HEAD}\n${server}\n` },
  ]);
}

/** `connectors/fx/src/actions.ts`, the module the loops below import their table from. */
function actionsModule(text: string): PackageSource {
  return { rel: "connectors/fx/src/actions.ts", text };
}

/** A module-level table whose `fx_frobnicate` a rebinding nearer the loop must hide. */
const MODULE_TABLE = `const ACTIONS = [{ action: "frobnicate" }];`;

describe("scanWriteToolRegistrations — reads a loop's table only through the binding the loop sees", () => {
  const IMPORTED_LOOP = `import { ACTIONS } from "./actions.ts";\n${LOOP}`;
  const REBOUND = /loop table `ACTIONS` is bound more than once where the loop reads it/;
  const NOT_CONSTANT =
    /loop table `ACTIONS` is not a constant array this file declares or imports by name/;
  const NOT_EXPORTED =
    /loop table `ACTIONS` is not one constant array its module declares and exports/;
  const cases: ReadonlyArray<readonly [string, () => WriteToolScan, RegExp]> = [
    [
      "a table the file neither declares nor imports",
      () => scanLoop(LOOP),
      /loop table `ACTIONS` is not bound where the loop reads it/,
    ],
    [
      "a parameter of the enclosing function",
      () =>
        scanLoop(`export function reg(ACTIONS: readonly { action: string }[]): void {\n${LOOP}\n}`),
      NOT_CONSTANT,
    ],
    [
      "a destructured binding",
      () => scanLoop(`const { ACTIONS } = loadConfig();\n${LOOP}`),
      NOT_CONSTANT,
    ],
    [
      "a `let` table, which can be reassigned",
      () => scanLoop(`let ACTIONS = [{ action: "frobnicate" }];\nACTIONS = pick();\n${LOOP}`),
      NOT_CONSTANT,
    ],
    [
      "an array literal its initializer goes on to change",
      () => scanLoop(`const ACTIONS = [{ action: "frobnicate" }].concat(MORE);\n${LOOP}`),
      NOT_CONSTANT,
    ],
    [
      "a default import, beside a same-named table in another function",
      () =>
        scanLoop(
          `import ACTIONS from "./actions.ts";\nexport function reads(): unknown {\n  const ACTIONS = [{ action: "frobnicate" }];\n  return ACTIONS;\n}\n${LOOP}`,
          actionsModule(`export default [{ action: "defrobnicate" }];\n`),
        ),
      NOT_CONSTANT,
    ],
    [
      "an `import =` binding, beside a same-named table in another function",
      () =>
        scanLoop(
          `import ACTIONS = Groups.Actions;\nexport function reads(): unknown {\n  const ACTIONS = [{ action: "frobnicate" }];\n  return ACTIONS;\n}\n${LOOP}`,
        ),
      NOT_CONSTANT,
    ],
    [
      "a table declared in a block the loop is outside of",
      () =>
        scanLoop(
          `export function reg(flag: boolean): void {\n  if (flag) {\n    const ACTIONS = [{ action: "frobnicate" }];\n  }\n${LOOP}\n}`,
        ),
      NOT_CONSTANT,
    ],
    [
      "a namespace import, beside a same-named table in another function",
      () =>
        scanLoop(
          `import * as ACTIONS from "./actions.ts";\nexport function reads(): unknown {\n  const ACTIONS = [{ action: "frobnicate" }];\n  return ACTIONS;\n}\n${LOOP}`,
          actionsModule(`export const x = 1;\n`),
        ),
      NOT_CONSTANT,
    ],
    [
      "a module-level table shadowed by a parameter of the enclosing function",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(ACTIONS: readonly { action: string }[]): void {\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by an enclosing loop's variable",
      () => scanLoop(`${MODULE_TABLE}\nfor (const ACTIONS of GROUPS) {\n${LOOP}\n}`),
      REBOUND,
    ],
    [
      "a table the file declares twice",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(): void {\n  const ACTIONS = [{ action: "defrobnicate" }];\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by an uninitialised declaration, assigned later",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(mode: string): void {\n  let ACTIONS: readonly { action: string }[];\n  ACTIONS = mode === "a" ? pick() : [];\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by an uninitialised declaration ended by a line break",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(): void {\n  let ACTIONS\n  ACTIONS = pick()\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a later declarator",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(): void {\n  const n = 1, ACTIONS = pick();\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a nested pattern element",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(cfg: Cfg): void {\n  const { tools: { ACTIONS } } = cfg;\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a rest element",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(cfg: Cfg): void {\n  const { a, ...ACTIONS } = cfg;\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by an array pattern element",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(groups: Cfg[]): void {\n  const [ACTIONS] = groups;\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a parameter pattern element",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg({ tools: { ACTIONS } }: Cfg): void {\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a method parameter",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport class Reg {\n  run(ACTIONS: readonly { action: string }[]): void {\n${LOOP}\n  }\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a parameter of an arrow with an object return type",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport const reg = (ACTIONS: readonly { action: string }[]): { ok: boolean } => {\n${LOOP}\n  return { ok: true };\n};`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a declaration after a function-typed return annotation",
      // `(x: string) => Promise<void> {` is a TYPE, but read as an arrow its expression "body" runs
      // past `make`'s body into the declaration after it: that must not bound the declaration.
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(): void {\n  function make(): (x: string) => Promise<void> {\n    return async () => {};\n  }\n  const ACTIONS = loadWrites();\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a decorated constructor parameter",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport class Reg {\n  constructor(@Inject() private readonly ACTIONS: { action: string }[]) {\n${LOOP}\n  }\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a `using` declaration",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(): void {\n  using ACTIONS = openGroups();\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a catch binding",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(): void {\n  try {\n    boom();\n  } catch (ACTIONS) {\n${LOOP}\n  }\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a for-await variable",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport async function reg(): Promise<void> {\n  for await (const ACTIONS of streamGroups()) {\n${LOOP}\n  }\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a for-in variable",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(): void {\n  for (const ACTIONS in GROUPS) {\n${LOOP}\n  }\n}`,
        ),
      REBOUND,
    ],
    [
      "a module-level table shadowed by a class declaration",
      () =>
        scanLoop(
          `${MODULE_TABLE}\nexport function reg(): void {\n  class ACTIONS {\n    static *[Symbol.iterator]() {\n      yield { action: "list" };\n    }\n  }\n${LOOP}\n}`,
        ),
      REBOUND,
    ],
    [
      "a table imported from a module that declares the name twice",
      () =>
        scanLoop(
          IMPORTED_LOOP,
          actionsModule(
            `export const ACTIONS = [{ action: "frobnicate" }];\nexport function other(): unknown {\n  const ACTIONS = [{ action: "defrobnicate" }];\n  return ACTIONS;\n}\n`,
          ),
        ),
      NOT_EXPORTED,
    ],
    [
      "a table its module re-exports rather than declares",
      () =>
        scanLoop(IMPORTED_LOOP, actionsModule(`export { ACTIONS } from "./tables.ts";\n`), {
          rel: "connectors/fx/src/tables.ts",
          text: `export const ACTIONS = [{ action: "frobnicate" }];\n`,
        }),
      NOT_EXPORTED,
    ],
    [
      "a module's private array of the name, beside an aliased export of another",
      () =>
        scanLoop(
          IMPORTED_LOOP,
          actionsModule(
            `const ACTIONS = [{ action: "frobnicate" }];\nconst WRITES = [{ action: "defrobnicate" }];\nexport { WRITES as ACTIONS, ACTIONS as READS };\n`,
          ),
        ),
      NOT_EXPORTED,
    ],
    [
      "a module's private array of the name, beside a re-export of it",
      () =>
        scanLoop(
          IMPORTED_LOOP,
          actionsModule(
            `const ACTIONS = [{ action: "frobnicate" }];\nexport const READS = ACTIONS;\nexport { ACTIONS } from "./tables.ts";\n`,
          ),
          {
            rel: "connectors/fx/src/tables.ts",
            text: `export const ACTIONS = [{ action: "defrobnicate" }];\n`,
          },
        ),
      NOT_EXPORTED,
    ],
    [
      "a module's private array of the name, beside `export *`",
      () =>
        scanLoop(
          IMPORTED_LOOP,
          actionsModule(
            `const ACTIONS = [{ action: "frobnicate" }];\nexport const READS = ACTIONS;\nexport * from "./tables.ts";\n`,
          ),
          {
            rel: "connectors/fx/src/tables.ts",
            text: `export const ACTIONS = [{ action: "defrobnicate" }];\n`,
          },
        ),
      NOT_EXPORTED,
    ],
    [
      "a table its module exports from inside a namespace",
      () =>
        scanLoop(
          IMPORTED_LOOP,
          actionsModule(
            `export namespace Groups {\n  export const ACTIONS = [{ action: "frobnicate" }];\n}\n`,
          ),
        ),
      NOT_EXPORTED,
    ],
    [
      "a table its module exports through an `export { ... }` clause",
      () =>
        scanLoop(
          IMPORTED_LOOP,
          actionsModule(`const ACTIONS = [{ action: "frobnicate" }];\nexport { ACTIONS };\n`),
        ),
      NOT_EXPORTED,
    ],
    [
      "a table imported from a module the scan does not read",
      () => scanLoop(`import { ACTIONS } from "@acme/actions";\n${LOOP}`),
      /loop table `ACTIONS` is imported from a module the scan does not read/,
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
      // Nothing is derived: not the decoy's `fx_list`, nor any table the binding was not.
      expect(ids(result)).toEqual([]);
    });
  }

  test("follows an aliased named import to the table its module declares", () => {
    const scan = scanLoop(
      `import { ACTIONS as STATUS_ACTIONS } from "./actions.ts";\n${LOOP.replace("of ACTIONS", "of STATUS_ACTIONS")}`,
      actionsModule(
        `export const ACTIONS = [{ action: "frobnicate" }, { action: "defrobnicate" }];\n`,
      ),
    );
    expect(scan.violations).toEqual([]);
    expect(ids(scan)).toEqual(["fx_defrobnicate", "fx_frobnicate"]);
    for (const r of scan.registrations) {
      expect(r.file).toBe("connectors/fx/src/server.ts");
      expect(r.origin).toBe("connectors/fx/src/actions.ts");
    }
  });

  test("reads a table the file declares there, whatever another file declares", () => {
    const scan = scanLoop(`const ACTIONS = [{ action: "frobnicate" }];\n${LOOP}`);
    expect(scan.violations).toEqual([]);
    expect(ids(scan)).toEqual(["fx_frobnicate"]);
  });

  test("reads the module's table, whatever another function in the file declares", () => {
    // The other function's `ACTIONS` is invisible at the loop, so it neither hides the module's
    // table nor stands in for it.
    const scan = scanLoop(
      `${MODULE_TABLE}\nexport function other(): unknown {\n  const ACTIONS = [{ action: "defrobnicate" }];\n  return ACTIONS;\n}\n${LOOP}`,
    );
    expect(scan.violations).toEqual([]);
    expect(ids(scan)).toEqual(["fx_frobnicate"]);
  });

  test("reads the table beside a one-line interface whose method signature names it", () => {
    // `run(ACTIONS: ...): void }` has no body; read as a method, the `{` past its `}` would be
    // `reg`'s, and its parameter would seem to shadow the table there.
    const scan = scanLoop(
      `${MODULE_TABLE}\ninterface Runner { run(ACTIONS: string[]): void }\nexport function reg(): void {\n${LOOP}\n}`,
    );
    expect(scan.violations).toEqual([]);
    expect(ids(scan)).toEqual(["fx_frobnicate"]);
  });

  test("reads a table declared inside the function around the loop", () => {
    const scan = scanLoop(
      `export function reg(): void {\n  const ACTIONS = [{ action: "frobnicate" }] as const;\n${LOOP}\n}`,
    );
    expect(scan.violations).toEqual([]);
    expect(ids(scan)).toEqual(["fx_frobnicate"]);
  });

  test("a dynamic import whose callback destructures the name does not bind it again", () => {
    // `import(...)` up to `Array.from` reads like `import ... from` to the span pattern; it is an
    // expression, so its `{ ACTIONS }` is not an import of the table.
    const scan = scanLoop(
      `const ACTIONS = [{ action: "frobnicate" }];\nexport async function sizes(): Promise<number> {\n  return import("hyparquet").then(({ ACTIONS }) => Array.from(ACTIONS).length);\n}\n${LOOP}`,
    );
    expect(scan.violations).toEqual([]);
    expect(ids(scan)).toEqual(["fx_frobnicate"]);
  });
});
