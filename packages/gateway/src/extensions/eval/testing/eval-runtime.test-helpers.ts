import { afterEach, beforeEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvalCase, EvalSuite } from "@nimbus-dev/registry-format";
import type { ServerSpec } from "../../../connectors/lazy-mesh/slot.ts";
import { EXTENSION_STAGE_DIR_NAME } from "../../../platform/sandbox/sandbox-cwd.ts";
import type { EvalMcpClient, EvalRuntimeDeps } from "../eval-runtime.ts";
import { type EvalPackageSource, EvalRunError, evalFilesDigest } from "../eval-source.ts";

export const SERVICE_ID = "ext_acme_x";

export type ToolImpl = (input: unknown, ctx?: { abortSignal?: AbortSignal }) => Promise<unknown>;

/** What the Nth client the fake factory builds does. */
interface ClientScript {
  tools?: Record<string, ToolImpl | "no-execute">;
  errors?: Record<string, unknown>;
  listThrows?: boolean;
  listHangs?: boolean;
  onList?: () => void;
  disconnect?: () => Promise<void>;
}

export interface Created {
  id: string;
  servers: Record<string, ServerSpec>;
  disconnects: number;
}

export function fakeFactory(scripts: ClientScript[]): {
  createClient: EvalRuntimeDeps["createClient"];
  created: Created[];
} {
  const created: Created[] = [];
  const createClient = (id: string, servers: Record<string, ServerSpec>): EvalMcpClient => {
    const script = scripts[created.length] ?? scripts.at(-1) ?? {};
    const rec: Created = { id, servers, disconnects: 0 };
    created.push(rec);
    const [serverKey] = Object.keys(servers);
    return {
      listToolsWithErrors: async () => {
        script.onList?.();
        if (script.listThrows === true) throw new Error("spawn failed");
        if (script.listHangs === true) await new Promise(() => {});
        const tools: Record<string, { execute?: ToolImpl }> = {};
        for (const [name, impl] of Object.entries(script.tools ?? {})) {
          tools[`${serverKey}_${name}`] = impl === "no-execute" ? {} : { execute: impl };
        }
        return { tools, errors: script.errors ?? {} };
      },
      disconnect: async () => {
        rec.disconnects += 1;
        await script.disconnect?.();
      },
    };
  };
  return { createClient, created };
}

export const text = (t: string, isError?: boolean): unknown => ({
  content: [{ type: "text", text: t }],
  ...(isError === undefined ? {} : { isError }),
});

export const echo: ToolImpl = async (input) => text(String((input as { say?: unknown }).say));

/** Never settles on its own; rejects when aborted (as a real client does). Records the signal. */
export function hanging(signals: AbortSignal[]): ToolImpl {
  return (_input, ctx) =>
    new Promise((_resolve, reject) => {
      const signal = ctx?.abortSignal;
      if (signal !== undefined) {
        signals.push(signal);
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }
    });
}

export function exactCase(name: string, tool: string, say: string, error = false): EvalCase {
  return { name, tool, input: { say }, expect: { rubric: "exact", value: say, error } };
}

export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "no error";
  } catch (e) {
    return e instanceof EvalRunError ? e.code : `not an EvalRunError: ${String(e)}`;
  }
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupEvalRuntimeTests() {
  let root: string;

  let pkg: string;

  let sandboxDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "nimbus-eval-runtime-"));
    pkg = join(root, "pkg");
    sandboxDir = join(root, "sandbox");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    mkdirSync(sandboxDir, { recursive: true });
    writeFileSync(join(pkg, "dist", "index.js"), "console.log(1);");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function source(cases: EvalCase[], suiteName = "basic"): EvalPackageSource {
    const files = ["dist/index.js"];
    const suite: EvalSuite = { file: `evals/${suiteName}.eval.json`, name: suiteName, cases };
    return {
      dir: pkg,
      extensionId: "acme.x",
      version: "1.2.3",
      serviceId: SERVICE_ID,
      entryRel: "dist/index.js",
      files,
      filesDigest: evalFilesDigest(pkg, files),
      suites: [suite],
    };
  }

  function deps(
    createClient: EvalRuntimeDeps["createClient"],
    extra: Partial<EvalRuntimeDeps> = {},
  ): EvalRuntimeDeps {
    return {
      sandboxDir,
      runtimeReadPaths: [join(root, "runtime")],
      canConfine: () => null,
      createClient,
      ...extra,
    };
  }

  function stageEntries(): string[] {
    const dir = join(sandboxDir, EXTENSION_STAGE_DIR_NAME);
    return existsSync(dir) ? readdirSync(dir) : [];
  }

  return {
    get root() {
      return root;
    },
    get pkg() {
      return pkg;
    },
    get sandboxDir() {
      return sandboxDir;
    },
    source,
    deps,
    stageEntries,
  };
}
