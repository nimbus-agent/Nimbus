// The mocks have to be in place before the command module below is loaded.
import "../../../test/helpers/cli-mocks.ts";

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const configMod = await import("../config.ts");
export const {
  runConfig,
  runConfigEdit,
  runConfigGet,
  runConfigList,
  runConfigSet,
  runConfigValidate,
} = configMod;

export function makeTmp(): string {
  return mkdtempSync(join(tmpdir(), "nimbus-cli-config-"));
}

/**
 * For the cases that let the `runConfig` DISPATCHER resolve its own paths: `NIMBUS_CONFIG_DIR` puts
 * the config dir in a fresh temp root on every OS, and APPDATA / LOCALAPPDATA / HOME / USERPROFILE /
 * XDG_* point every OTHER directory `getCliPlatformPaths()` can resolve under that root too. So a
 * regression that wrote anywhere but the config dir — `set` landing in the data dir, say — lands in
 * the temp root, where the test sees it, instead of in the developer's real profile. The env the
 * dispatcher reads or launches from (EDITOR, the telemetry overrides, the demo switches) is cleared.
 * Stated bound: macOS's `os.homedir()` ignores an in-process HOME, so there the DATA dir still
 * resolves under the real home; the config dir is redirected everywhere.
 */
export function relocateConfigEnv(): { root: string; configDir: string; restore: () => void } {
  const keys = [
    "APPDATA",
    "LOCALAPPDATA",
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "NIMBUS_CONFIG_DIR",
    "NIMBUS_DEMO",
    "NIMBUS_GATEWAY_SOCKET",
    "NIMBUS_PROFILE",
    "EDITOR",
    "NIMBUS_TELEMETRY_ENABLED",
    "NIMBUS_TELEMETRY_ENDPOINT",
    "NIMBUS_TELEMETRY_FLUSH_SECONDS",
  ] as const;
  // The temp root first: if creating it threw, the environment must not be left half-cleared.
  const root = makeTmp();
  const configDir = join(root, "config");
  mkdirSync(configDir);
  const saved = new Map<string, string | undefined>(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  process.env["NIMBUS_CONFIG_DIR"] = configDir;
  process.env["APPDATA"] = join(root, "appdata");
  process.env["LOCALAPPDATA"] = join(root, "localappdata");
  process.env["HOME"] = join(root, "home");
  process.env["USERPROFILE"] = join(root, "home");
  process.env["XDG_CONFIG_HOME"] = join(root, "xdg-config");
  process.env["XDG_DATA_HOME"] = join(root, "xdg-data");
  return {
    root,
    configDir,
    restore: () => {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
