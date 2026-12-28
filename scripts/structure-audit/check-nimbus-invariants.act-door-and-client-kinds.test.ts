import { describe, expect, test } from "bun:test";
import {
  checkActDoorConfinement,
  checkFleetClientKindConfinement,
  checkPushClientKindConfinement,
  type FileEntry,
} from "./check-nimbus-invariants.ts";

describe("D32(e)(f)(g) — the act door", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const ACT = "packages/gateway/src/mcp-sink/capture-act.ts";
  const GATE = "packages/gateway/src/mcp-sink/capture-gate.ts";

  test("allows the definition and the gate's call", () => {
    expect(
      checkActDoorConfinement([
        file(ACT, "export async function acceptAction(d) {}"),
        file(GATE, "return acceptAction(deps, caller, row, act);"),
      ]),
    ).toEqual([]);
  });

  test("(e) FAILS when acceptAction is named anywhere else", () => {
    const v = checkActDoorConfinement([
      file("packages/gateway/src/ipc/capture-rpc.ts", "acceptAction(d, c, r, a)"),
    ]);
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe("act-door-accept-action");
  });

  test("(e) AD2: acceptAction named in ipc/approvals-rpc.ts is still a violation (it reaches the door through acceptCapture)", () => {
    const v = checkActDoorConfinement([
      file("packages/gateway/src/ipc/approvals-rpc.ts", "acceptAction(d, c, r, a)"),
    ]);
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe("act-door-accept-action");
  });

  test("(e) importing a DIFFERENT symbol from capture-act.ts is not a violation", () => {
    expect(
      checkActDoorConfinement([
        file(
          "packages/gateway/src/ipc/capture-rpc.ts",
          'import { outcomeRefOf } from "../mcp-sink/capture-act.ts";',
        ),
      ]),
    ).toEqual([]);
  });

  test("(e) ignores a mention in a comment or a string", () => {
    expect(
      checkActDoorConfinement([
        file(
          "packages/gateway/src/x.ts",
          '// acceptAction is gate-only\nconst s = "acceptAction";',
        ),
      ]),
    ).toEqual([]);
  });

  test.each([
    'import { ToolExecutor } from "../engine/executor.ts";',
    'import type { HITL_REQUIRED } from "../engine/executor.ts";',
    'import { agentDoorRow } from "../connectors/connector-writes/agent-door.ts";',
    'import type { X } from "../connectors/registry.ts";',
    'export * from "../connectors/x.ts";',
    'export type { Y } from "../engine/executor";',
    'const m = await import("../engine/executor.ts");',
    'import "../connectors/side-effect.ts";',
    'import {\n  a,\n  b,\n} from "../connectors/registry.ts";',
    'import { HITL_REQUIRED } from "../engine/executor.js";',
    'import { HITL_REQUIRED } from "../engine/executor.mjs";',
    'export { X } from "../engine/executor.mts";',
    'const e = require("../engine/executor.ts");',
    "const c = require('../connectors/registry.cjs');",
    'import executor = require("../engine/executor");',
    "const m = await import(`../engine/executor.ts`);",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a template specifier is the fixture
    "const m = await import(`../connectors/${name}.ts`);",
  ])("(f) FAILS: an mcp-sink file %s", (line) => {
    const v = checkActDoorConfinement([file("packages/gateway/src/mcp-sink/capture-x.ts", line)]);
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe("mcp-sink-no-executor-or-connectors");
  });

  test("(f) a semicolon-free allowed import does not hide a forbidden one after it", () => {
    const v = checkActDoorConfinement([
      file(
        "packages/gateway/src/mcp-sink/capture-x.ts",
        'import { serviceOf } from "../engine/service-of.ts"\nimport type { X } from "../connectors/registry.ts"',
      ),
    ]);
    expect(v).toHaveLength(1);
    expect(v[0]?.line).toBe(2);
  });

  test("(f) allows engine/service-of.ts, a test file, and files outside mcp-sink/", () => {
    expect(
      checkActDoorConfinement([
        file(ACT, 'import { serviceOf } from "../engine/service-of.ts";'),
        file(
          "packages/gateway/src/mcp-sink/capture-act.test.ts",
          'import { HITL_REQUIRED } from "../engine/executor.ts";',
        ),
        file(
          "packages/gateway/src/ipc/capture-rpc.ts",
          'import { ToolExecutor } from "../engine/executor.ts";',
        ),
      ]),
    ).toEqual([]);
  });

  test("(g) the mcpToolId literal is confined to capture-validate.ts under mcp-sink/", () => {
    expect(
      checkActDoorConfinement([
        file(
          "packages/gateway/src/mcp-sink/capture-validate.ts",
          'if (Object.hasOwn(input, "mcpToolId")) {}',
        ),
        file("packages/gateway/src/ipc/capture-rpc.ts", "payload: { mcpToolId: toolId, input }"),
      ]),
    ).toEqual([]);
    const v = checkActDoorConfinement([file(GATE, 'payload["mcpToolId"] = x;')]);
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe("mcp-sink-mcptoolid-literal");
  });

  test("(g) a comment mentioning mcpToolId does not trip it", () => {
    expect(checkActDoorConfinement([file(GATE, "// never set mcpToolId here")])).toEqual([]);
  });
});

describe("D28 — push ClientKind confinement (oncall push)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const ROGUE = "packages/gateway/src/agents/rogue.ts";
  const RUNNER = "packages/gateway/src/oncall-push/push-runner.ts";
  const EGRESS = "packages/gateway/src/egress/egress-bearing-kinds.ts";
  const flagged = (files: FileEntry[]): boolean =>
    checkPushClientKindConfinement(files).some((v) => v.rule === "D28-push-client-kind");

  test("flags an object-literal kind outside the runner", () => {
    expect(flagged([file(ROGUE, `const caller = { clientId: id, kind: "push" };`)])).toBe(true);
  });
  test("flags a SINGLE-quoted kind outside the runner", () => {
    expect(flagged([file(ROGUE, "const caller = { clientId: id, kind: 'push' };")])).toBe(true);
    expect(flagged([file(ROGUE, "const k = 'push' as ClientKind;")])).toBe(true);
  });
  test("the runner no longer wears the kind (Phase 10 IC3: it pushes records, it dispatches no agent), so the literal is flagged there too", () => {
    expect(flagged([file(RUNNER, `caller: { clientId: "oncall-push", kind: "push" },`)])).toBe(
      true,
    );
    expect(flagged([file(RUNNER, "const x = 1;")])).toBe(false);
  });
  test("the unquoted `push: null` egress entry is allow-listed in EGRESS, flagged elsewhere", () => {
    const entry = `  fleet: null,\n  push: null,\n});`;
    expect(flagged([file(EGRESS, entry)])).toBe(false);
    expect(flagged([file(ROGUE, entry)])).toBe(true);
  });
  test("does not flag the owner-scoped map entry `push: false` or array push()", () => {
    expect(flagged([file("packages/gateway/src/ipc/agents-rpc.ts", "  push: false,")])).toBe(false);
    expect(flagged([file(ROGUE, "out.push(row);")])).toBe(false);
  });
  test("ignores test files", () => {
    expect(flagged([file("packages/gateway/src/x.test.ts", `kind: "push"`)])).toBe(false);
  });
});

describe("D28 — fleet ClientKind confinement (I38)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const ROGUE = "packages/gateway/src/agents/rogue.ts";
  const KIND_DEF = "packages/gateway/src/ipc/server/client-kind.ts";
  const EGRESS = "packages/gateway/src/egress/egress-bearing-kinds.ts";
  const INVOKER = "packages/gateway/src/fleet/fleet-invoker.ts";
  const flagged = (files: FileEntry[]): boolean =>
    checkFleetClientKindConfinement(files).some((v) => v.rule === "D28-fleet-client-kind");

  // ---- positive: one per assignment shape the rule claims to cover -------------------------

  test("flags a SINGLE-quoted kind outside the allow-list", () => {
    expect(flagged([file(ROGUE, "const caller = { clientId: id, kind: 'fleet' };")])).toBe(true);
  });

  test("flags the REAL egress classification shape copy-pasted elsewhere", () => {
    // The rule could not see this until the unquoted-key alternative was added: the map-key
    // alternative required a QUOTED `"fleet":`, while the shipped map writes it bare.
    expect(
      flagged([
        file(
          ROGUE,
          `export const M = {
  fleet: null,
};`,
        ),
      ]),
    ).toBe(true);
  });

  test("does NOT flag a command-map entry — the value is what discriminates", () => {
    // `fleet:` also names the namespace in the CLI command map. Pinning the alternative to a
    // `null` value is what keeps the rule off it; a bare `fleet:` rule would false-positive here
    // and get weakened until it caught nothing.
    expect(flagged([file(ROGUE, `const H = { fleet: runFleet, exec: runExec };`)])).toBe(false);
  });

  test("does NOT flag a bare forbid-list element", () => {
    expect(flagged([file(ROGUE, `const F = new Set(["clip", "fleet", "exec"]);`)])).toBe(false);
  });

  test("flags an object-literal property — the copy-paste case", () => {
    expect(flagged([file(ROGUE, `const caller = { clientId: id, kind: "fleet" };`)])).toBe(true);
  });

  test("flags a plain assignment to any identifier ending in kind", () => {
    expect(flagged([file(ROGUE, `let callerKind = "fleet";`)])).toBe(true);
    expect(flagged([file(ROGUE, `ctx.kind = "fleet";`)])).toBe(true);
  });

  test("flags a ClientKind-typed declaration", () => {
    expect(flagged([file(ROGUE, `const k: ClientKind = "fleet";`)])).toBe(true);
  });

  test("flags a ClientKind assertion", () => {
    expect(flagged([file(ROGUE, `dispatch(method, params, "fleet" as ClientKind);`)])).toBe(true);
  });

  test("flags a ClientKindStore.declare second argument", () => {
    expect(flagged([file(ROGUE, `store.declare(clientId, "fleet");`)])).toBe(true);
  });

  test("flags a second copy of the egress classification", () => {
    expect(flagged([file(ROGUE, `const map = { "fleet": null, mcp: "mcp" };`)])).toBe(true);
  });

  test("flags a line-broken literal — a formatter must not disarm the rule", () => {
    // Prettier/Biome will break a long property onto two lines; a per-line scan alone misses it.
    expect(flagged([file(ROGUE, `const caller = {\n  kind:\n    "fleet",\n};`)])).toBe(true);
  });

  test("reports the line the literal is assigned on, exactly once", () => {
    // Regression guard for the two-line window: a violation wholly on line N must not ALSO be
    // reported as the tail of line N-1's window, which would double-count it at the wrong line.
    const v = checkFleetClientKindConfinement([
      file(ROGUE, `const a = 1;\nconst caller = { kind: "fleet" };\nconst b = 2;`),
    ]);
    expect(v).toHaveLength(1);
    expect(v[0]?.line).toBe(2);
    expect(v[0]?.snippet).toBe(`const caller = { kind: "fleet" };`);
  });

  // ---- negative: the legitimate occurrences -------------------------------------------------

  test("does not flag the ClientKind union member in its own definition file", () => {
    const union = `export type ClientKind = "cli" | "mcp" | "ui" | "http" | "chatops" | "fleet" | "unknown";`;
    expect(flagged([file(KIND_DEF, union)])).toBe(false);
    // And not even when it appears somewhere the allow-list does NOT cover: a union member is a
    // type declaration, not an attribution being assigned to a caller.
    expect(flagged([file(ROGUE, union)])).toBe(false);
  });

  test("the unquoted `fleet: null` egress entry is allow-listed in EGRESS, flagged elsewhere", () => {
    // INVERTED deliberately. This test previously asserted the rule flagged NEITHER file, which
    // encoded a real limitation as if it were intent: the map-key alternative required a QUOTED
    // `"fleet":` while the shipped map writes it bare, so a copy-paste of the real egress
    // classification into any file passed. The alternative is now pinned to a `null` VALUE, which
    // separates an egress classification from a command-map entry without matching a bare string.
    const entry = `  chatops: null,\n  fleet: null,\n});`;
    expect(flagged([file(EGRESS, entry)])).toBe(false); // allow-listed: this is its home
    expect(flagged([file(ROGUE, entry)])).toBe(true); // the copy-paste the rule exists to catch
  });

  test("does not flag FLEET_ELIGIBILITY — `preflight` contains `fleet` as a substring", () => {
    expect(
      flagged([
        file(
          "packages/gateway/src/ipc/agents-rpc.ts",
          `  "agents.preflight": "excluded_side_effects",\n  "agents.catchup": "eligible",`,
        ),
      ]),
    ).toBe(false);
  });

  test("does not flag a BARE `fleet` string — the LAN forbid-list and CLI map both need one", () => {
    // Load-bearing. A bare-string rule would false-positive on both of these, and a rule that
    // false-positives on legitimate code gets weakened or allow-listed until it catches nothing.
    expect(flagged([file("packages/gateway/src/ipc/lan-rpc.ts", `  "exec",\n  "fleet",`)])).toBe(
      false,
    );
    expect(flagged([file("packages/cli/src/commands/index.ts", `  fleet: runFleet,`)])).toBe(false);
  });

  // ---- negative: the structural exemptions --------------------------------------------------

  test("allows every file on the allow-list, including one that does not exist yet", () => {
    // fleet-invoker.ts is created in a later task. An allow-list entry for an absent file must be
    // inert, not an error.
    expect(
      checkFleetClientKindConfinement([
        file(KIND_DEF, `const resolved: ClientKind = "fleet";`),
        file(EGRESS, `const m = { "fleet": null };`),
        file(INVOKER, `const caller = { clientId, kind: "fleet" };`),
      ]),
    ).toEqual([]);
  });

  test("ignores .test.ts files", () => {
    expect(flagged([file("packages/gateway/src/fleet/fleet-store.test.ts", `kind: "fleet"`)])).toBe(
      false,
    );
  });

  /** Proves stripComments is actually exercised for THIS rule, not merely shared and untested here. */
  test("does not flag a mere mention in a comment", () => {
    expect(
      flagged([file(ROGUE, `// the invoker sets kind: "fleet" on its caller\nconst x = 1;`)]),
    ).toBe(false);
  });
});
