import { loadNimbusFilesystemRootsFromConfigDir } from "../config/filesystem-toml.ts";
import { configuredRoots, loadRegisteredRoots } from "../index/registered-roots-store.ts";

export type ConfiguredSearchRoot = {
  readonly path: string;
  readonly exclude: readonly string[];
  readonly codeIndex: boolean;
  /** `nimbus.toml` has a block for it; otherwise only `nimbus index add` registered it. */
  readonly fromConfig: boolean;
};

/** Every configured folder, a missing one included: `[[filesystem.roots]]` and `nimbus index add`. */
export function loadConfiguredSearchRoots(configDir: string): ConfiguredSearchRoot[] {
  const toml = loadNimbusFilesystemRootsFromConfigDir(configDir);
  const inConfig = new Set(toml);
  return configuredRoots(toml, loadRegisteredRoots(configDir)).map((r) => ({
    path: r.path,
    exclude: r.exclude,
    codeIndex: r.codeIndex,
    fromConfig: inConfig.has(r),
  }));
}
