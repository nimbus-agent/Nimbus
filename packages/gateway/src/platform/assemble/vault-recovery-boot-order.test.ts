import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";

import { ScriptedVault } from "../../testing/scripted-vault.ts";
import type { PlatformPaths } from "../paths.ts";
import { createBootVault } from "./vault-recovery-boot.ts";

/** Every index of `needle` in `src`. */
function indexesOf(src: string, needle: string): number[] {
  const out: number[] = [];
  for (let i = src.indexOf(needle); i !== -1; i = src.indexOf(needle, i + 1)) out.push(i);
  return out;
}

/**
 * Why the boot order in `assemble.ts` source is wrong, or `[]`. Comments are stripped first. The
 * boot vault, the Microsoft key repair and the sweep must each appear exactly once; the repair
 * follows `createBootVault(` and precedes the sweep (a per-service token it restores must not be
 * parked `unauthenticated`), and the sweep precedes the LLM registry read and EVERY
 * `ensureAnchorKeypair(` call (there are two today, so that needle is checked against its first
 * occurrence and must appear at least once).
 */
function bootOrderViolations(source: string): string[] {
  const src = stripComments(source);
  const problems: string[] = [];
  const once = (needle: string): number => {
    const at = indexesOf(src, needle);
    if (at.length !== 1) problems.push(`${needle} appears ${String(at.length)} times, not once`);
    return at[0] ?? -1;
  };
  const boot = once("createBootVault(");
  const migrate = once("restoreUnreadableMicrosoftKeys(");
  const sweep = once("sweepUnreadableVaultKeysOrWarn(");
  const llm = once("buildLlmRegistryFromToml(");
  const anchors = indexesOf(src, "ensureAnchorKeypair(");
  if (anchors.length === 0) problems.push("ensureAnchorKeypair( does not appear");
  if (problems.length > 0) return problems;
  if (!(boot < migrate)) problems.push("the Microsoft key repair runs before createBootVault");
  if (!(migrate < sweep)) problems.push("the sweep runs before the Microsoft key repair");
  if (!(sweep < llm)) problems.push("the sweep runs after buildLlmRegistryFromToml");
  if (!(sweep < Math.min(...anchors))) problems.push("the sweep runs after ensureAnchorKeypair");
  return problems;
}

describe("assemble.ts boot order", () => {
  test("migration, then sweep, after createBootVault and before the first other Vault reads", () => {
    const src = readFileSync(join(import.meta.dir, "..", "assemble.ts"), "utf8");
    expect(bootOrderViolations(src)).toEqual([]);
  });

  test("the order check can fail", () => {
    const [boot, migrate, sweep, llm, anchor] = [
      "const v = createBootVault(p);",
      "await restoreUnreadableMicrosoftKeys(v);",
      "sweepUnreadableVaultKeysOrWarn(d);",
      "buildLlmRegistryFromToml(db);",
      "ensureAnchorKeypair(v);",
    ];
    const good = [boot, migrate, sweep, llm, anchor, anchor];
    expect(bootOrderViolations(good.join("\n"))).toEqual([]);
    expect(bootOrderViolations([boot, migrate, llm, anchor, sweep].join("\n"))).toEqual([
      "the sweep runs after buildLlmRegistryFromToml",
      "the sweep runs after ensureAnchorKeypair",
    ]);
    // The sweep follows the migration, so a migration after createBootVault orders it too.
    expect(bootOrderViolations([migrate, sweep, boot, llm, anchor].join("\n"))).toEqual([
      "the Microsoft key repair runs before createBootVault",
    ]);
    // The migration after the sweep (where it ran before this fix) fails.
    expect(bootOrderViolations([boot, sweep, migrate, llm, anchor].join("\n"))).toEqual([
      "the sweep runs before the Microsoft key repair",
    ]);
    // A call only in a comment does not count.
    expect(bootOrderViolations([boot, migrate, `// ${sweep}`, llm, anchor].join("\n"))).toEqual([
      "sweepUnreadableVaultKeysOrWarn( appears 0 times, not once",
    ]);
    expect(bootOrderViolations([boot, sweep, llm, anchor].join("\n"))).toEqual([
      "restoreUnreadableMicrosoftKeys( appears 0 times, not once",
    ]);
    expect(bootOrderViolations([boot, migrate, sweep, sweep, llm, anchor].join("\n"))).toEqual([
      "sweepUnreadableVaultKeysOrWarn( appears 2 times, not once",
    ]);
    expect(bootOrderViolations([boot, migrate, sweep, llm].join("\n"))).toEqual([
      "ensureAnchorKeypair( does not appear",
    ]);
  });
});

describe("createBootVault", () => {
  const paths = (demo: boolean): PlatformPaths => ({
    runtimeDir: "data",
    baseConfigDir: "cfg",
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: "cfg",
    dataDir: "data",
    logDir: "log",
    socketPath: "sock",
    extensionsDir: "ext",
    tempDir: "tmp",
    sandboxDir: "sandbox",
    ...(demo ? { demo: true } : {}),
  });

  test("createBootVault wraps a custom vault and a demo root's ephemeral vault", async () => {
    const fake = new ScriptedVault();
    fake.script.set("github.pat", "unreadable");
    const info: string[] = [];
    const custom = await createBootVault(paths(false), fake, { info: (m) => info.push(m) });
    expect(await custom.vault.get("github.pat")).toBeNull();
    expect(custom.vaultLedger.keys()).toEqual(["github.pat"]);
    expect(await custom.vault.probeReadable?.("github.pat")).toBe("unreadable");

    const demo = await createBootVault(paths(true), undefined, { info: (m) => info.push(m) });
    await demo.vault.set("a.b", "v");
    expect(await demo.vault.get("a.b")).toBe("v");
    expect(demo.vault.probeReadable).toBeUndefined();
    expect(demo.vaultLedger.keys()).toEqual([]);
    expect(info).toEqual([]);
  });
});
