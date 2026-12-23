import { describe, expect, test } from "bun:test";
import {
  constStatement,
  declaredInputKeys,
  followedConstStatement,
  withSchemaArgumentDeclarations,
} from "./connector-schema-source.ts";
import type { PackageSource } from "./connector-write-registrations.ts";

/**
 * A write tool's input schema declared in a sibling file and imported into the registering file —
 * connectors 0.25.0's `import { triageArgs } from "./triage.ts"`. The follower reads it only through
 * one unaliased, relative named import of a const its module declares once, with `export`.
 */
const TOOLS = "connectors/fx/src/tools.ts";
const TRIAGE = "connectors/fx/src/triage.ts";

const SCHEMA_MODULE = `import { z } from "zod";
const base = z.object({ findingId: z.string() });
export const triageArgs = base.extend({ state: z.enum(["a"]), note: z.string().optional() });
const unrelated = z.object({ secretKey: z.string() });`;

function follow(
  importLine: string,
  arg = "triageArgs",
  module = SCHEMA_MODULE,
  file: string | null = TOOLS,
): string[] {
  const sources: PackageSource[] = [{ rel: TRIAGE, text: module }];
  const code = `${importLine}\nregisterWriteTool("fx_t", cfg, "d", ${arg}, h);`;
  const call = code.slice(code.indexOf("("), code.lastIndexOf(")") + 1);
  return declaredInputKeys(withSchemaArgumentDeclarations(sources, code, call, file ?? undefined));
}

describe("withSchemaArgumentDeclarations follows a schema imported by name", () => {
  test("a schema const imported by name from a sibling file, with its .extend chain", () => {
    expect(follow(`import { triageArgs } from "./triage.ts";`)).toEqual([
      "findingId",
      "note",
      "state",
    ]);
    // An extensionless specifier, and a mixed clause, resolve the same file.
    expect(follow(`import { other, triageArgs } from "./triage";`)).toEqual([
      "findingId",
      "note",
      "state",
    ]);
  });

  test("an unrelated const in the imported file is not the tool's input", () => {
    expect(follow(`import { triageArgs } from "./triage.ts";`)).not.toContain("secretKey");
  });

  const notFound: ReadonlyArray<readonly [string, string, string?, string?]> = [
    ["an aliased import", `import { triageArgs as args } from "./triage.ts";`, "args"],
    ["an import aliased onto the name", `import { otherArgs as triageArgs } from "./triage.ts";`],
    ["a namespace import", `import * as triage from "./triage.ts";`, "triage.triageArgs"],
    ["a default import", `import triageArgs from "./triage.ts";`],
    ["a non-relative import", `import { triageArgs } from "@fx/triage";`],
    [
      "a name imported twice",
      `import { triageArgs } from "./triage.ts";\nimport { triageArgs } from "./triage.ts";`,
    ],
    [
      "a const declared twice in its module",
      `import { triageArgs } from "./triage.ts";`,
      "triageArgs",
      `${SCHEMA_MODULE}\nfunction f() { const triageArgs = z.object({ other: z.string() }); }`,
    ],
    [
      "a const its module does not export",
      `import { triageArgs } from "./triage.ts";`,
      "triageArgs",
      SCHEMA_MODULE.replace("export const", "const"),
    ],
    ["a module the sources do not hold", `import { triageArgs } from "./missing.ts";`],
  ];
  for (const [what, importLine, arg, module] of notFound) {
    test(`${what} is not followed`, () => {
      expect(follow(importLine, arg, module)).toEqual([]);
    });
  }

  test("without the registering file's path nothing is followed across files", () => {
    expect(
      follow(`import { triageArgs } from "./triage.ts";`, "triageArgs", SCHEMA_MODULE, null),
    ).toEqual([]);
  });

  test("an import-like line inside a string or a comment is not an import", () => {
    const line = `import { triageArgs } from "./triage.ts";`;
    expect(follow(`const doc = '${line}';`)).toEqual([]);
    expect(follow(`const doc = \`\n${line}\n\`;`)).toEqual([]);
    expect(follow(`// ${line}`)).toEqual([]);
    expect(follow(`/* ${line} */`)).toEqual([]);
  });
});

describe("followedConstStatement and a typed const", () => {
  test("constStatement reads a const with a type annotation", () => {
    expect(constStatement("const cfg: WriteToolConfig<A> = { mutates: 'x' };", "cfg")).toBe(
      "const cfg: WriteToolConfig<A> = { mutates: 'x' };",
    );
  });

  test("an arrow type or a nested generic in the annotation is skipped whole", () => {
    const arrow = "const pick: (p: P) => Q = z.object({ id: z.string() });";
    expect(constStatement(`${arrow}\nconst other = 1;`, "pick")).toBe(arrow);
    const nested = "const cfg: Record<string, (p: P) => Promise<Q>> = { mutates: 'x' };";
    expect(constStatement(nested, "cfg")).toBe(nested);
    // An arrow type's `=>` is not the initializer's `=`: a const with no initializer is none.
    expect(constStatement("declare const pick: (p: P) => Q;", "pick")).toBeUndefined();
  });

  test("an unannotated const wins over an earlier annotated one (what callers always read)", () => {
    const code =
      "function a() { const body: R = {}; }\nfunction b() { const body = z.object({ k: z.string() }); }";
    expect(constStatement(code, "body")).toBe("const body = z.object({ k: z.string() });");
  });

  test("a `const` spelled inside a string is not a declaration", () => {
    const real = "const a = z.object({ k: z.string() });";
    expect(constStatement(`const doc = "const a = 1;";\n${real}`, "a")).toBe(real);
  });

  test("a local const first, else the const a named import binds", () => {
    const module = `export const triageConfig: WriteToolConfig<A> = { mutates: "fx.t" };`;
    const sources: PackageSource[] = [{ rel: TRIAGE, text: module }];
    const importing = `import { triageConfig } from "./triage.ts";`;
    expect(followedConstStatement(sources, importing, TOOLS, "triageConfig")).toBe(
      `const triageConfig: WriteToolConfig<A> = { mutates: "fx.t" };`,
    );
    const local = `const triageConfig = { mutates: "fx.local" };`;
    expect(followedConstStatement(sources, local, TOOLS, "triageConfig")).toBe(local);
    const aliased = `import { triageConfig as c } from "./triage.ts";`;
    expect(followedConstStatement(sources, aliased, TOOLS, "c")).toBeUndefined();
  });
});

describe("a schema taken out of the registrar kit", () => {
  const KIT_FILE = "connectors/svc/src/tools/writes.ts";
  const kitCode =
    'const { reg, repoArg } = kit;\nreg("t", repoArg.extend({ id: z.string() }), run);';
  const host = (file: string, text: string) => ({ rel: `connectors/svc/src/tools/${file}`, text });
  const registrars = host("registrars.ts", "const repoArg = z.object({ repo: z.string() });");
  const keysWith = (sources: { rel: string; text: string }[], code = kitCode): string[] =>
    declaredInputKeys(
      withSchemaArgumentDeclarations(
        sources,
        code,
        '("t", repoArg.extend({ id: z.string() }), run)',
        KIT_FILE,
      ),
    );

  test("is read from the one file of the same connector that declares it", () => {
    expect(keysWith([registrars])).toEqual(["id", "repo"]);
  });

  test("is not guessed when two files declare it, when another connector does, or when the kit does not carry it", () => {
    expect(keysWith([registrars, host("other.ts", registrars.text)])).toEqual(["id"]);
    expect(
      keysWith([{ rel: "connectors/other/src/registrars.ts", text: registrars.text }]),
    ).toEqual(["id"]);
    expect(keysWith([registrars], "const { reg } = kit;")).toEqual(["id"]);
  });
});
