import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetLayeredConfigForTests, initLayeredConfig } from "../config/layered-config.ts";
import { rpcConfigValidate } from "./diagnostics-rpc/config.ts";
import type { DiagnosticsRpcContext } from "./diagnostics-rpc/context.ts";

type Validation = { ok: boolean; errors: string[]; warnings: string[] };

/** Runs `run` over a config folder holding `files`, with the profile `work` active. */
function withFiles(files: Record<string, string>, run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-unknown-settings-"));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    initLayeredConfig(dir, { explicitProfile: "work" });
    run(dir);
  } finally {
    forgetLayeredConfigForTests(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

function validate(dir: string): Validation {
  const outcome = rpcConfigValidate({ configDir: dir } as DiagnosticsRpcContext);
  return (outcome as { value: Validation }).value;
}

describe("config.validate warnings", () => {
  test("names the file, for base and profile, and stays ok", () => {
    withFiles(
      {
        "nimbus.toml": "enabled = true\n[lm]\n[llm]\nnosuchkey = 1\n",
        "nimbus.work.toml": "[llm]\nlocal_modle = 1\n[telemetry\n",
      },
      (dir) => {
        expect(validate(dir)).toEqual({
          ok: true,
          errors: [],
          warnings: [
            'nimbus.toml: "enabled" stands outside every section, so nothing reads it',
            "nimbus.toml: there is no section [lm]; did you mean [llm]?",
            'nimbus.toml: [llm] has no setting "nosuchkey"',
            'nimbus.work.toml: [llm] has no setting "local_modle"; did you mean "local_model"?',
            'nimbus.work.toml: a line that starts with "[" is not a section header, so the lines under it are not read (after [llm])',
          ],
        });
      },
    );
  });

  // The profile's array table replaces the base's in the merged document, so only the file's own
  // text still holds the base file's key.
  test("judges an array table of the base file that the profile also has", () => {
    withFiles(
      {
        "nimbus.toml": '[[filesystem.roots]]\npaht = "a"\n',
        "nimbus.work.toml": '[[filesystem.roots]]\npath = "b"\n',
      },
      (dir) => {
        expect(validate(dir).warnings).toEqual([
          'nimbus.toml: [[filesystem.roots]] has no setting "paht"; did you mean "path"?',
        ]);
      },
    );
  });

  test("shows 20 and counts the rest", () => {
    const keys = Array.from({ length: 23 }, (_, i) => `unknown_${String(i)} = 1`).join("\n");
    withFiles({ "nimbus.toml": `[llm]\n${keys}\n` }, (dir) => {
      const { warnings } = validate(dir);
      expect(warnings).toHaveLength(21);
      expect(warnings.at(-1)).toBe("and 3 more");
    });
  });

  test("never carries a value", () => {
    const token = `ghp_${"Ab1".repeat(12)}`;
    withFiles(
      {
        "nimbus.toml": `a = "${token}"\n[llm]\nnosuch = "${token}"\n[github]\nwatch_repos = [\n["${token}"],\n]\n`,
      },
      (dir) => {
        const { warnings } = validate(dir);
        expect(warnings).toHaveLength(3);
        expect(warnings.join("\n")).not.toContain(token);
      },
    );
  });

  test("a file that cannot be read is an error, and the other is still judged", () => {
    withFiles({ "nimbus.toml": "[llm]\nnosuch = 1\n" }, (dir) => {
      mkdirSync(join(dir, "nimbus.work.toml"));
      const v = validate(dir);
      expect(v.ok).toBe(false);
      expect(v.warnings).toEqual(['nimbus.toml: [llm] has no setting "nosuch"']);
    });
  });
});

describe("userLayerTexts", () => {
  test("reads before any snapshot, and again after an edit", () => {
    withFiles({ "nimbus.toml": "a = 1\n" }, (dir) => {
      const reader = initLayeredConfig(dir, { explicitProfile: "work" });
      expect(reader.userLayerTexts().map((l) => [l.layer.kind, l.text])).toEqual([
        ["base", "a = 1\n"],
      ]);
      writeFileSync(join(dir, "nimbus.work.toml"), "b = 2\n");
      expect(reader.userLayerTexts().map((l) => [l.layer.kind, l.text])).toEqual([
        ["base", "a = 1\n"],
        ["profile", "b = 2\n"],
      ]);
    });
  });
});
