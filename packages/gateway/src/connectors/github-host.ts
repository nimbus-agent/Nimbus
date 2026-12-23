import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { readConnectorSecret } from "./connector-vault.ts";
import { resolveGithubBase } from "./github-api-base.ts";

/**
 * Which GitHub the stored token is for. `unreadable`: the address of an Enterprise Server may be
 * stored and cannot be read (a macOS keychain item of another build, a locked keychain, a Vault
 * error), so the token must not be sent to github.com.
 */
export type GithubHost = "dotcom" | "enterprise" | "unreadable";

const API_BASE = "github.api_base";

export async function githubHostFromVault(vault: NimbusVault): Promise<GithubHost> {
  try {
    const stored = await readConnectorSecret(vault, "github", "api_base");
    if (stored !== null) {
      const base = resolveGithubBase(stored);
      return base.ok && base.host === null ? "dotcom" : "enterprise";
    }
    // The macOS Vault gives null for an item it may not read, as it does for one that is not there.
    const probe = (await vault.probeReadable?.(API_BASE)) ?? "absent";
    return probe === "absent" || probe === "readable" ? "dotcom" : "unreadable";
  } catch {
    return "unreadable";
  }
}
