import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { unknownSettings } from "@nimbus-dev/registry-format/known-settings";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { appendFilesystemRoot } from "../lib/toml-append.ts";
import {
  makeTmp,
  relocateConfigEnv,
  runConfigGet,
  runConfigList,
  runConfigSet,
  runConfigValidate,
} from "./testing/config.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runConfigValidate", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  it("sets exitCode=0 on ok=true and prints no warnings/errors", async () => {
    const ipc = createMockIpcClient([{ ok: true, errors: [], warnings: [] }]);
    await runConfigValidate(ipc.client);
    expect(ipc.calls[0]).toEqual({ method: "config.validate", params: {} });
    expect(process.exitCode).toBe(0);
    expect(out.stdout).toBe("");
  });

  it("sets exitCode=1 on ok=false and prints errors/warnings", async () => {
    const ipc = createMockIpcClient([
      { ok: false, errors: ["bad value"], warnings: ["deprecated"] },
    ]);
    await runConfigValidate(ipc.client);
    expect(process.exitCode).toBe(1);
    expect(out.stdout).toContain("warning: deprecated");
    expect(out.stdout).toContain("error: bad value");
  });
});

describe("runConfigList", () => {
  let tmp: string;
  beforeEach(() => {
    out.reset();
    tmp = makeTmp();
  });
  afterEach(() => {
    clearFixture();
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });

  it("prints the path and (file missing) when the file does not exist", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    runConfigList(tomlPath);
    expect(out.stdout).toContain(tomlPath);
    expect(out.stdout).toContain("(file missing)");
  });

  it("says so when none of the listed keys is set, instead of printing no table at all", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    writeFileSync(tomlPath, '[llm]\nlocal_model = "qwen3:14b"\n', "utf8");
    // Without the three NIMBUS_TELEMETRY_* overrides a shell may carry: one of them is a row.
    const env = relocateConfigEnv();
    try {
      runConfigList(tomlPath);
    } finally {
      env.restore();
    }
    expect(out.stdout).toContain(
      "None of the keys an environment variable can override is set, in the file or in the environment.",
    );
    expect(out.stdout).not.toContain("Key\tSource\tValue");
    // The file body still follows.
    expect(out.stdout).toContain('local_model = "qwen3:14b"');
  });

  it("points at the reference on the web for the other overrides, not at source files", () => {
    runConfigList(join(tmp, "nimbus.toml"));
    expect(out.stdout).toContain(
      "(the full list: https://github.com/nimbus-agent/Nimbus/blob/main/docs/cli-reference.md#environment-variables)",
    );
    expect(out.stdout).not.toContain("packages/gateway");
  });

  it("prints the toml body when present", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    writeFileSync(tomlPath, "[telemetry]\nenabled = true\n", "utf8");
    runConfigList(tomlPath);
    expect(out.stdout).toContain("[telemetry]");
    expect(out.stdout).toContain("enabled = true");
  });

  it("prints the env-override legend", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    runConfigList(tomlPath);
    expect(out.stdout).toContain("NIMBUS_PROFILE");
  });

  it("prints env(...) as source when an env var overrides a key", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    const savedEnv = process.env["NIMBUS_TELEMETRY_ENABLED"];
    process.env["NIMBUS_TELEMETRY_ENABLED"] = "true";
    try {
      runConfigList(tomlPath);
    } finally {
      if (savedEnv === undefined) {
        delete process.env["NIMBUS_TELEMETRY_ENABLED"];
      } else {
        process.env["NIMBUS_TELEMETRY_ENABLED"] = savedEnv;
      }
    }
    // env source rows produce "env (NIMBUS_TELEMETRY_ENABLED)" in the Source column
    expect(out.stdout).toContain("env (NIMBUS_TELEMETRY_ENABLED)");
  });

  it("prints 'file' as source when key comes from the toml file", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    // Ensure no env var overrides telemetry.enabled
    const savedEnv = process.env["NIMBUS_TELEMETRY_ENABLED"];
    delete process.env["NIMBUS_TELEMETRY_ENABLED"];
    writeFileSync(tomlPath, "[telemetry]\nenabled = false\n", "utf8");
    try {
      runConfigList(tomlPath);
    } finally {
      if (savedEnv !== undefined) {
        process.env["NIMBUS_TELEMETRY_ENABLED"] = savedEnv;
      }
    }
    // file source rows produce "file" in the Source column
    expect(out.stdout).toContain("file");
    expect(out.stdout).toContain("telemetry.enabled");
  });
});

describe("runConfigGet", () => {
  let tmp: string;
  beforeEach(() => {
    out.reset();
    tmp = makeTmp();
  });
  afterEach(() => {
    clearFixture();
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });

  it("prints the value from the file when no env override", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    writeFileSync(tomlPath, "[telemetry]\nenabled = true\n", "utf8");
    runConfigGet(tomlPath, "telemetry.enabled");
    expect(out.stdout.trim().length).toBeGreaterThan(0);
  });

  it("prints (not set) when key absent", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    // A NIMBUS_TELEMETRY_ENABLED in the shell running the tests would be the value.
    const env = relocateConfigEnv();
    try {
      runConfigGet(tomlPath, "telemetry.enabled");
    } finally {
      env.restore();
    }
    expect(out.stdout).toContain("(not set)");
  });

  it("prints env value and env label when env var overrides", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    const savedEnv = process.env["NIMBUS_TELEMETRY_ENABLED"];
    process.env["NIMBUS_TELEMETRY_ENABLED"] = "false";
    try {
      runConfigGet(tomlPath, "telemetry.enabled");
    } finally {
      if (savedEnv === undefined) {
        delete process.env["NIMBUS_TELEMETRY_ENABLED"];
      } else {
        process.env["NIMBUS_TELEMETRY_ENABLED"] = savedEnv;
      }
    }
    expect(out.stdout).toContain("false");
    expect(out.stdout).toContain("(from env");
  });

  it("rejects missing/non-dotted key", () => {
    expect(() => runConfigGet("/tmp/nimbus.toml", "")).toThrow("Usage: nimbus config get");
    expect(() => runConfigGet("/tmp/nimbus.toml", "nodot")).toThrow("Usage: nimbus config get");
  });
});

describe("runConfigSet", () => {
  let tmp: string;
  beforeEach(() => {
    out.reset();
    tmp = makeTmp();
  });
  afterEach(() => {
    clearFixture();
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  });

  it("writes the key into the toml file", () => {
    const tomlPath = join(tmp, "nimbus.toml");
    writeFileSync(tomlPath, "[telemetry]\nenabled = false\n", "utf8");
    runConfigSet(tomlPath, "telemetry.enabled", "true");
    const body = readFileSync(tomlPath, "utf8");
    expect(body).toContain("enabled = true");
    expect(out.stdout).toContain(`Updated telemetry.enabled in ${tomlPath}`);
  });

  it("rejects empty key/value or missing dot", () => {
    expect(() => runConfigSet("/tmp/nimbus.toml", "", "value")).toThrow("Usage: nimbus config set");
    expect(() => runConfigSet("/tmp/nimbus.toml", "nodot", "value")).toThrow(
      "Usage: nimbus config set",
    );
    expect(() => runConfigSet("/tmp/nimbus.toml", "section.key", "")).toThrow(
      "Usage: nimbus config set",
    );
  });
});

describe("config set/get refuse a nested-table key with an actionable message (#1382)", () => {
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    clearFixture();
    process.exitCode = 0;
  });

  // `llm.tasks.<task>` is the natural thing to type once per-task routing exists, and it used to
  // succeed while doing nothing. The refusal has to name the command that DOES work, or the user
  // is left with a rejection and no route forward.
  it("names `nimbus llm use` for an llm.tasks.* key", () => {
    const dir = makeTmp();
    const p = join(dir, "nimbus.toml");
    writeFileSync(p, "[llm]\nprefer_local = true\n");
    expect(() => runConfigSet(p, "llm.tasks.classification", "ollama/llama3.2:latest")).toThrow(
      /nimbus llm use classification ollama\/llama3\.2:latest/,
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes nothing when it refuses", () => {
    const dir = makeTmp();
    const p = join(dir, "nimbus.toml");
    const before = "[llm]\nprefer_local = true\n";
    writeFileSync(p, before);
    expect(() => runConfigSet(p, "llm.tasks.classification", "x")).toThrow();
    expect(readFileSync(p, "utf8")).toBe(before);
    rmSync(dir, { recursive: true, force: true });
  });

  // A non-llm nested key has no dedicated command to point at, so it must NOT claim one.
  it("does not invent an llm command for an unrelated nested key", () => {
    const dir = makeTmp();
    const p = join(dir, "nimbus.toml");
    writeFileSync(p, "");
    expect(() => runConfigSet(p, "sync.service.github", "x")).toThrow(/nested table/i);
    expect(() => runConfigSet(p, "sync.service.github", "x")).not.toThrow(/nimbus llm use/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("config get refuses the same key rather than echoing an inert line", () => {
    const dir = makeTmp();
    const p = join(dir, "nimbus.toml");
    writeFileSync(p, '[llm]\nprefer_local = true\n\ntasks.classification = "x"\n');
    expect(() => runConfigGet(p, "llm.tasks.classification")).toThrow(/nested table/i);
    rmSync(dir, { recursive: true, force: true });
  });

  it("an ordinary section.key still sets and gets", () => {
    const dir = makeTmp();
    const p = join(dir, "nimbus.toml");
    writeFileSync(p, "");
    runConfigSet(p, "telemetry.enabled", "true");
    out.reset();
    runConfigGet(p, "telemetry.enabled");
    expect(out.stdout).toContain("true");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("runConfigSet says when a setting does not exist", () => {
  let tmp: string;
  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
    tmp = makeTmp();
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    process.exitCode = 0;
  });

  // `tmp` holds nothing but the settings file: no gateway state, so nothing can be asked.
  const set = (key: string, value = "1"): string => {
    const path = join(tmp, "nimbus.toml");
    runConfigSet(path, key, value);
    return readFileSync(path, "utf8");
  };

  it("is silent for a known setting", () => {
    set("llm.local_model", "qwen3");
    expect(out.stderr).toBe("");
  });

  it("names an unknown key, keeps it written and exits 0", () => {
    expect(set("llm.nosuchkey")).toContain("nosuchkey = 1");
    expect(out.stderr.trim()).toBe('Written, but [llm] has no setting "nosuchkey"');
    expect(process.exitCode).toBe(0);
  });

  it("refuses a yes/no setting with another value and writes nothing", () => {
    const before = set("llm.enforce_air_gap", "true");
    expect(() => set("llm.enforce_air_gap", "yes")).toThrow(
      "llm.enforce_air_gap takes true or false. Nothing was written.",
    );
    expect(set("llm.enforce_air_gap", "true")).toBe(before);
    expect(set("llm.enforce_air_gap", "false")).toContain("enforce_air_gap = false");
  });

  it("suggests the nearest key", () => {
    set("llm.local_modle", "x");
    expect(out.stderr.trim()).toBe(
      'Written, but [llm] has no setting "local_modle"; did you mean "local_model"?',
    );
  });

  it("names an unknown table and never the value", () => {
    const value = `ghp_${"Ab1".repeat(12)}`;
    set("lm.prefer_local", value);
    expect(out.stderr.trim()).toBe("Written, but there is no section [lm]; did you mean [llm]?");
    expect(out.stderr).not.toContain(value);
    expect(process.exitCode).toBe(0);
  });
});

describe("the file nimbus init writes", () => {
  it("has no setting that nothing reads", () => {
    const dir = makeTmp();
    try {
      appendFilesystemRoot(dir, dir);
      expect(unknownSettings(readFileSync(join(dir, "nimbus.toml"), "utf8"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
