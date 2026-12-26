import { readFileSync } from "node:fs";
import { join } from "node:path";

// The CLI cannot import the gateway, so this mirrors `packages/gateway/src/config/active-profile.ts`
// (order: env, then marker, then "default"). `profiles-cli-parity.test.ts` pins the slug rule.
export const PROFILE_NAME_RE = /^[a-z0-9_-]{1,32}$/i;

const PROFILE_MARKER = ".nimbus-profile";

function checked(name: string, origin: string): string {
  if (!PROFILE_NAME_RE.test(name)) {
    throw new Error(
      `Invalid profile name "${name}" (from ${origin}): use 1-32 letters, digits, "_" or "-".`,
    );
  }
  return name;
}

/**
 * The profile marker's trimmed content, or undefined when absent, empty or "default". A marker
 * that exists but cannot be read throws an error naming the file, as the gateway's boot read does.
 */
export function readProfileMarker(configDir: string): string | undefined {
  const p = join(configDir, PROFILE_MARKER);
  let raw: string;
  try {
    raw = readFileSync(p, "utf8").trim();
  } catch (e) {
    if (e instanceof Error && (e as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw new Error(
      `could not read the profile marker ${p}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (raw === "" || raw === "default") {
    return undefined;
  }
  return raw;
}

/** `readProfileMarker` for display (`nimbus profile list`): an unreadable marker reads as absent. */
export function tryReadProfileMarker(configDir: string): string | undefined {
  try {
    return readProfileMarker(configDir);
  } catch {
    return undefined;
  }
}

/** The active profile and where it came from (the gateway's `ProfileSource`, minus "argument"). */
export type CliResolvedProfile = {
  readonly name: string;
  readonly source: "env" | "marker" | "default";
};

export function resolveCliActiveProfileWithSource(
  configDir: string,
  env: (k: string) => string | undefined = (k) => process.env[k],
): CliResolvedProfile {
  const fromEnv = env("NIMBUS_PROFILE")?.trim();
  if (fromEnv !== undefined && fromEnv !== "" && fromEnv !== "default") {
    return { name: checked(fromEnv, "NIMBUS_PROFILE"), source: "env" };
  }
  const marker = readProfileMarker(configDir);
  if (marker !== undefined) {
    return { name: checked(marker, PROFILE_MARKER), source: "marker" };
  }
  return { name: "default", source: "default" };
}

export function resolveCliActiveProfile(
  configDir: string,
  env: (k: string) => string | undefined = (k) => process.env[k],
): string {
  return resolveCliActiveProfileWithSource(configDir, env).name;
}

/** The profile as `CliPlatformPaths` carries it. */
export type CliProfile = {
  readonly name: string;
  /** True for a profile with its own root; none exists yet. */
  readonly separate: boolean;
  readonly source: CliResolvedProfile["source"];
  /** A separate profile's id, which scopes its credential store. */
  readonly scope?: string;
  /** Why the chosen profile cannot be used. `name` is then empty, never "default". */
  readonly problem?: string;
};

/** `resolveCliActiveProfileWithSource` that keeps a refusal for the command that uses the name. */
export function readCliProfile(
  configDir: string,
  env: (k: string) => string | undefined = (k) => process.env[k],
): CliProfile {
  try {
    return { ...resolveCliActiveProfileWithSource(configDir, env), separate: false };
  } catch (e) {
    const fromEnv = env("NIMBUS_PROFILE")?.trim();
    const source =
      fromEnv === undefined || fromEnv === "" || fromEnv === "default" ? "marker" : "env";
    return {
      name: "",
      separate: false,
      source,
      problem: e instanceof Error ? e.message : String(e),
    };
  }
}

/** The profile, refused when it cannot be used. */
export function usableCliProfile(profile: CliProfile): CliProfile {
  if (profile.problem !== undefined) throw new Error(profile.problem);
  return profile;
}

/** Where `nimbus config set|edit` writes: the active profile's file (even if missing), else nimbus.toml. */
export function cliWriteTargetPath(paths: {
  readonly configDir: string;
  readonly profile: CliProfile;
}): string {
  const { configDir } = paths;
  const { name } = usableCliProfile(paths.profile);
  return join(configDir, name === "default" ? "nimbus.toml" : `nimbus.${name}.toml`);
}
