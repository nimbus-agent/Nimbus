import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PROFILE_NAME_RE, tryReadProfileMarker } from "./active-profile.ts";

const PROFILE_MARKER = ".nimbus-profile";
const PROFILE_PREFIX = "nimbus.";
const PROFILE_SUFFIX = ".toml";

export type ProfileSummary = { name: string; active: boolean };

export class ProfileManager {
  private readonly configDir: string;

  constructor(configDir: string) {
    this.configDir = configDir;
    if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });
  }

  private readActiveMarker(): string | undefined {
    return tryReadProfileMarker(this.configDir);
  }

  private profileTomlPath(name: string): string {
    return join(this.configDir, `${PROFILE_PREFIX}${name}${PROFILE_SUFFIX}`);
  }

  private listProfileNames(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.configDir);
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const n of names) {
      if (n.startsWith(PROFILE_PREFIX) && n.endsWith(PROFILE_SUFFIX) && n !== "nimbus.toml") {
        out.push(n.slice(PROFILE_PREFIX.length, -PROFILE_SUFFIX.length));
      }
    }
    return out.sort((a, b) => a.localeCompare(b));
  }

  list(): ProfileSummary[] {
    const active = this.readActiveMarker();
    return this.listProfileNames().map((name) => ({ name, active: name === active }));
  }

  getActive(): string | undefined {
    return this.readActiveMarker();
  }

  create(name: string): void {
    if (!PROFILE_NAME_RE.test(name) || name === "default") {
      throw new Error(`Invalid profile name: ${name}`);
    }
    const dest = this.profileTomlPath(name);
    try {
      writeFileSync(dest, `schema_version = 1\nprofile_name = "${name}"\n`, {
        encoding: "utf8",
        flag: "wx",
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`Profile already exists: ${name}`);
      }
      throw err;
    }
  }

  /**
   * Makes `name` the active profile. `default` (the base `nimbus.toml`) removes the marker, as
   * `nimbus profile switch default` does; the desktop's Profiles panel offers it since the
   * 2026-12-12 Windows smoke pass found no way back to the default profile from the app.
   */
  switchTo(name: string): void {
    if (name === "default") {
      rmSync(join(this.configDir, PROFILE_MARKER), { force: true });
      return;
    }
    const dest = this.profileTomlPath(name);
    if (!existsSync(dest)) throw new Error(`Profile not found: ${name}`);
    writeFileSync(join(this.configDir, PROFILE_MARKER), `${name}\n`, "utf8");
  }

  delete(name: string): void {
    if (this.readActiveMarker() === name) {
      throw new Error(`Cannot delete active profile: ${name}`);
    }
    const dest = this.profileTomlPath(name);
    if (!existsSync(dest)) throw new Error(`Profile not found: ${name}`);
    rmSync(dest, { force: true });
  }

  vaultKeyPrefix(): string {
    const active = this.readActiveMarker();
    return active === undefined ? "" : `profile/${active}/`;
  }
}
