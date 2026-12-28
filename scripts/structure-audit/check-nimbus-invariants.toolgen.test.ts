import { describe, expect, test } from "bun:test";
import {
  checkBrokeredFetchLiteralConfinement,
  checkGeneratedManifestConfinement,
  checkSavedToolAccessorConfinement,
  checkToolgenModelDoorConfinement,
  checkToolgenVaultKeyConfinement,
  type FileEntry,
} from "./check-nimbus-invariants.ts";

describe("D29(a) — nimbus/fetch method literal confinement (I39)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const definition = "packages/gateway/src/toolgen/toolgen-types.ts";
  const elsewhere = "packages/gateway/src/toolgen/toolgen-rogue.ts";

  test("allows the definition site", () => {
    expect(
      checkBrokeredFetchLiteralConfinement([
        file(definition, 'export const BROKERED_FETCH_METHOD = "nimbus/fetch";'),
      ]),
    ).toEqual([]);
  });

  test("a comment mentioning the method does NOT trip it", () => {
    expect(
      checkBrokeredFetchLiteralConfinement([
        file(
          elsewhere,
          '// this asks the broker to call "nimbus/fetch" on our behalf\nconst x = 1;',
        ),
      ]),
    ).toEqual([]);
  });

  test("FAILS on a second CODE occurrence", () => {
    expect(
      checkBrokeredFetchLiteralConfinement([file(elsewhere, 'const METHOD = "nimbus/fetch";')]),
    ).toHaveLength(1);
  });

  test("FAILS regardless of quote style", () => {
    expect(
      checkBrokeredFetchLiteralConfinement([file(elsewhere, "const m = `nimbus/fetch`;")]),
    ).toHaveLength(1);
  });

  test("does not trip on an unrelated string sharing a prefix", () => {
    expect(
      checkBrokeredFetchLiteralConfinement([
        file(elsewhere, 'const m = "nimbus/fetch-something-else";'),
      ]),
    ).toEqual([]);
  });
});

describe("D29(b) — generated-manifest constructor confinement (I39)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const definition = "packages/gateway/src/toolgen/toolgen-stub.ts";
  const elsewhere = "packages/gateway/src/toolgen/toolgen-rogue.ts";

  test("allows the one approved definition with an empty network literal", () => {
    expect(
      checkGeneratedManifestConfinement([
        file(
          definition,
          "export function buildGeneratedManifest(toolId) {\n  return { permissions: { network: [] } };\n}",
        ),
      ]),
    ).toEqual([]);
  });

  test("does NOT trip on an ordinary call, an import, or a typeof query", () => {
    expect(
      checkGeneratedManifestConfinement([
        file(
          elsewhere,
          'import { buildGeneratedManifest } from "./toolgen-stub.ts";\nconst m = buildGeneratedManifest("tg_a");\ntype M = ReturnType<typeof buildGeneratedManifest>;',
        ),
      ]),
    ).toEqual([]);
  });

  test("FAILS on a second definition elsewhere", () => {
    expect(
      checkGeneratedManifestConfinement([
        file(elsewhere, "export function buildGeneratedManifest(toolId) { return {}; }"),
      ]),
    ).toHaveLength(1);
  });

  test("FAILS when the approved file assigns network a non-empty literal", () => {
    expect(
      checkGeneratedManifestConfinement([
        file(
          definition,
          'export function buildGeneratedManifest(toolId) {\n  return { permissions: { network: ["api.example.com"] } };\n}',
        ),
      ]),
    ).toHaveLength(1);
  });

  test("does not trip on a non-literal network assignment in the approved file", () => {
    expect(
      checkGeneratedManifestConfinement([
        file(
          definition,
          "export function buildGeneratedManifest(toolId, opts) {\n  return { permissions: { network: opts.network } };\n}",
        ),
      ]),
    ).toEqual([]);
  });
});

describe("D29(c) — toolgen. Vault-key prefix confinement (I39)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const definition = "packages/gateway/src/toolgen/toolgen-credentials.ts";
  const elsewhere = "packages/gateway/src/toolgen/toolgen-rogue.ts";

  test("allows the one composition site", () => {
    expect(
      checkToolgenVaultKeyConfinement([
        file(
          definition,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: source-text fixture under audit
          "return `toolgen.${toolId}.${slug}`;",
        ),
      ]),
    ).toEqual([]);
  });

  test("FAILS on a toolgen. key composed outside toolgen-credentials.ts", () => {
    expect(
      checkToolgenVaultKeyConfinement([
        file(
          elsewhere,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: source-text fixture under audit
          "const leaked = `toolgen.${toolId}.${slug}`;",
        ),
      ]),
    ).toHaveLength(1);
  });

  test("does not trip on the unrelated single-segment extension id", () => {
    expect(
      checkToolgenVaultKeyConfinement([
        file(
          "packages/gateway/src/toolgen/toolgen-stub.ts",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: source-text fixture under audit
          "id: `toolgen.${toolId}`,",
        ),
      ]),
    ).toEqual([]);
  });
});

describe("D29(d) — saved-tool accessor confinement (I40)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const store = "packages/gateway/src/toolgen/toolgen-saved-store.ts";
  const elsewhere = "packages/gateway/src/toolgen/toolgen-rogue.ts";

  test("allows the store defining and using its own private directory constant", () => {
    expect(
      checkSavedToolAccessorConfinement([
        file(
          store,
          'const SAVED_DIR = "saved";\n' +
            "export function savedToolDir(configDir, toolId) {\n" +
            "  return join(configDir, STORE_DIR, SAVED_DIR, toolId);\n" +
            "}",
        ),
      ]),
    ).toEqual([]);
  });

  test("does NOT trip on the sanctioned accessor itself", () => {
    expect(
      checkSavedToolAccessorConfinement([
        file(
          elsewhere,
          'import { readVerifiedSavedTool } from "./toolgen-saved-store.ts";\n' +
            "const r = await readVerifiedSavedTool(configDir, toolId, pubkeyB64);",
        ),
      ]),
    ).toEqual([]);
  });

  /**
   * The must-fail fixture (task brief step 2): without this, the rule's green is
   * indistinguishable from a rule that matches nothing at all — precisely the failure mode a
   * `/toolgen[\\/]saved/` path-text form would have shipped silently, since zero such literals
   * exist anywhere in this tree.
   */
  test("FAILS when the store's private directory constant is named outside the store", () => {
    expect(
      checkSavedToolAccessorConfinement([
        file(elsewhere, 'const dir = join(configDir, "toolgen", SAVED_DIR, toolId);'),
      ]),
    ).toHaveLength(1);
  });

  test("FAILS on a hypothetical non-verifying accessor name", () => {
    expect(
      checkSavedToolAccessorConfinement([
        file(
          elsewhere,
          "export function readSavedToolUnverified(dir) {\n" +
            '  return JSON.parse(readFileSync(join(dir, "artifact.json"), "utf8"));\n' +
            "}",
        ),
      ]),
    ).toHaveLength(1);
  });

  test("FAILS on a hypothetical raw-artifact accessor name", () => {
    expect(
      checkSavedToolAccessorConfinement([
        file(elsewhere, "export function rawSavedArtifact(dir) { return readFileSync(dir); }"),
      ]),
    ).toHaveLength(1);
  });

  test("a mention inside a comment does not trip it", () => {
    expect(
      checkSavedToolAccessorConfinement([
        file(elsewhere, "// never add a rawSavedArtifact or readSavedToolUnverified helper here"),
      ]),
    ).toEqual([]);
  });
});

describe("D51 - the model's door to saved generated tools stays confined (I60)", () => {
  const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
  const SRC = "packages/gateway/src/";
  const DOOR = `${SRC}toolgen/toolgen-model-door.ts`;
  const GOOD: FileEntry[] = [
    file(
      DOOR,
      'export function buildModelGeneratedTools() { buildGeneratedTools(); getAgentRequestToolgenModelAsk(); } export function pinReadVerified() {} const T = "tool.model.invoke";',
    ),
    file(`${SRC}toolgen/toolgen-agent-tools.ts`, "export function buildGeneratedTools() {}"),
    file(`${SRC}toolgen/toolgen-invoke-gate.ts`, "export function invokeSavedTool() {}"),
    file(`${SRC}ipc/toolgen-rpc.ts`, "invokeSavedTool();"),
    file(`${SRC}platform/assemble/toolgen-boot.ts`, "invokeSavedTool(); pinReadVerified();"),
    file(`${SRC}engine/agent.ts`, "buildModelGeneratedTools(); getAgentRequestToolgenModelAsk();"),
    file(
      `${SRC}engine/agent-request-context.ts`,
      "toolgenModelAsk?: X; export function getAgentRequestToolgenModelAsk() {}",
    ),
    file(`${SRC}engine/run-ask.ts`, "store.toolgenModelAsk = x;"),
    file(`${SRC}engine/executor/hitl-required.ts`, 'const s = new Set(["tool.model.invoke"]);'),
  ];
  const rules = (files: FileEntry[]): string[] =>
    checkToolgenModelDoorConfinement(files).map((v) => v.rule);

  test("the sanctioned layout is clean", () => {
    expect(checkToolgenModelDoorConfinement(GOOD)).toEqual([]);
  });

  test.each([
    ["buildModelGeneratedTools();", "(a) a second surface offering generated tools"],
    ["buildGeneratedTools();", "(b) a tool built from an unfiltered list"],
    ["invokeSavedTool();", "(c) a spawn outside the CLI path and the door's binding"],
    ["pinReadVerified();", "(d) the pin outside its two sites"],
    ["store.toolgenModelAsk = () => ok;", "(e) a second setter of the owner-only slot"],
    ["getAgentRequestToolgenModelAsk();", "(e) a reader outside the agent and the door"],
    ['const t = "tool.model.invoke";', "(f) the action type spelled elsewhere"],
  ])("%s is refused outside its sites: %s", (body) => {
    expect(rules([...GOOD, file(`${SRC}ipc/other.ts`, body)])).toContain(
      "toolgen-model-door-confined",
    );
  });

  test("(c), (d) the door's binding sits in the tool generation boot, not in the gateway's start itself", () => {
    for (const body of ["invokeSavedTool();", "pinReadVerified();"]) {
      expect(rules([...GOOD, file(`${SRC}platform/assemble.ts`, body)]), body).toEqual([
        "toolgen-model-door-confined",
      ]);
    }
  });

  test("(f) the type sits in the HITL frozen set, not in the executor's facade", () => {
    const facade = file(`${SRC}engine/executor.ts`, 'const s = new Set(["tool.model.invoke"]);');
    expect(rules([...GOOD, facade])).toEqual(["toolgen-model-door-confined"]);
  });

  test("the type inside a longer string (a diagnostic) is not the type", () => {
    const msg = file(
      `${SRC}ipc/x.ts`,
      "const m = 'The \"tool.model.invoke\" action needs consent';",
    );
    expect(rules([...GOOD, msg])).toEqual([]);
    const bare = file(`${SRC}ipc/x.ts`, "const t = `tool.model.invoke`;");
    expect(rules([...GOOD, bare])).toContain("toolgen-model-door-confined");
  });

  test("an aliased import is still caught; a comment or a test file is not", () => {
    expect(
      rules([...GOOD, file(`${SRC}ipc/x.ts`, 'import { invokeSavedTool as run } from "./y.ts";')]),
    ).toContain("toolgen-model-door-confined");
    expect(
      rules([...GOOD, file(`${SRC}ipc/x.ts`, "// invokeSavedTool() is not called here")]),
    ).toEqual([]);
    expect(rules([...GOOD, file(`${SRC}ipc/x.test.ts`, "invokeSavedTool();")])).toEqual([]);
  });
});
