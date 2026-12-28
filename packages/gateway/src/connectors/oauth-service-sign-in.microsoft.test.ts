/** Which key each Microsoft connector takes its token from. */
import { describe, expect, test } from "bun:test";

import { createMemoryVault } from "../testing/bun-test-support.ts";
import type { NimbusVault, VaultProbe } from "../vault/nimbus-vault.ts";
import { COPYING, resolveMicrosoftKey } from "./oauth-service-sign-in.ts";

const payload = (...scopes: string[]): string => JSON.stringify({ accessToken: "a", scopes });
const MAIL = payload("Mail.Read", "User.Read");
const FILES = payload("Files.Read.All", "User.Read");
const NO_SCOPES = JSON.stringify({ accessToken: "a" });

// Seen by `outlook`, so MAIL covers it and FILES does not. `unreadable` and `locked` are probes.
const OWN = {
  absent: null,
  covers: MAIL,
  other: FILES,
  noScopes: NO_SCOPES,
  unreadable: "unreadable",
  locked: "locked",
  copying: COPYING,
} as const;
const SHARED = { absent: null, empty: "", covers: MAIL, other: FILES, noScopes: NO_SCOPES };

type Expected = "own" | "shared" | "none";
type Row = readonly [keyof typeof OWN, "alone" | "held", readonly Expected[]];

/** One result per `SHARED` column, in its order. */
const TABLE: readonly Row[] = [
  ["absent", "alone", ["none", "none", "shared", "none", "shared"]],
  ["absent", "held", ["none", "none", "none", "none", "none"]],
  ["covers", "alone", ["own", "own", "own", "own", "own"]],
  ["covers", "held", ["own", "own", "own", "own", "own"]],
  ["other", "alone", ["none", "none", "shared", "none", "none"]],
  ["other", "held", ["none", "none", "shared", "none", "none"]],
  ["noScopes", "alone", ["own", "own", "own", "own", "own"]],
  ["noScopes", "held", ["own", "own", "own", "own", "own"]],
  ["unreadable", "alone", ["own", "own", "shared", "own", "shared"]],
  ["unreadable", "held", ["own", "own", "shared", "own", "shared"]],
  ["locked", "alone", ["own", "own", "shared", "own", "shared"]],
  ["locked", "held", ["own", "own", "shared", "own", "shared"]],
  ["copying", "alone", ["none", "none", "none", "none", "none"]],
  ["copying", "held", ["none", "none", "none", "none", "none"]],
];

async function vaultWith(own: keyof typeof OWN, shared: string | null, others: string) {
  const inner = createMemoryVault();
  if (shared !== null) await inner.set("microsoft.oauth", shared);
  if (others === "held") await inner.set("onedrive.oauth", FILES);
  const value = OWN[own];
  if (own !== "unreadable" && own !== "locked") {
    if (value !== null) await inner.set("outlook.oauth", value);
    return inner;
  }
  const probe = async (key: string): Promise<VaultProbe> => {
    if (key === "outlook.oauth") return own;
    return (await inner.get(key)) === null ? "absent" : "readable";
  };
  return { ...inner, probeReadable: probe } satisfies NimbusVault;
}

const KEYS: Readonly<Record<Expected, string | null>> = {
  own: "outlook.oauth",
  shared: "microsoft.oauth",
  none: null,
};

describe("resolveMicrosoftKey", () => {
  for (const [own, others, expected] of TABLE) {
    for (const [i, [name, shared]] of Object.entries(SHARED).entries()) {
      test(`own ${own}, shared ${name}, others ${others}: ${expected[i]}`, async () => {
        const vault = await vaultWith(own, shared, others);
        expect(await resolveMicrosoftKey(vault, "outlook")).toBe(KEYS[expected[i] ?? "none"]);
      });
    }
  }

  test("the copies an old version made of a OneDrive sign-in leave only OneDrive on", async () => {
    const vault = createMemoryVault();
    for (const key of ["microsoft", "onedrive", "outlook", "teams"]) {
      await vault.set(`${key}.oauth`, FILES);
    }
    expect(await resolveMicrosoftKey(vault, "onedrive")).toBe("onedrive.oauth");
    expect(await resolveMicrosoftKey(vault, "outlook")).toBeNull();
    expect(await resolveMicrosoftKey(vault, "teams")).toBeNull();
  });

  test("while a removal is copying, a connector with no own key is still served", async () => {
    const vault = createMemoryVault();
    await vault.set("microsoft.oauth", NO_SCOPES);
    await vault.set("outlook.oauth", COPYING);
    expect(await resolveMicrosoftKey(vault, "teams")).toBe("microsoft.oauth");
  });
});
