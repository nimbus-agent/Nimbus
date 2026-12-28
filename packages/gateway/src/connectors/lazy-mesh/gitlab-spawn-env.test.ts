/**
 * `ensureGitlabMcp` and the stored `gitlab.api_base`: the connector accepts a plain-http base, so an
 * unusable one FAILS CLOSED here (no spawn, a warning that never names the host).
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

import { createMockVault } from "../../vault/mock.ts";
import { ensureGitlabMcp } from "./connector-spawns.ts";
import type { MeshSpawnContext } from "./slot.ts";

async function spawnWith(apiBase: string): Promise<{ spawned: number; warnings: string[] }> {
  const vault = createMockVault();
  await vault.set("gitlab.pat", "glpat_test");
  await vault.set("gitlab.api_base", apiBase);
  const warnings: string[] = [];
  let spawned = 0;
  await ensureGitlabMcp({
    vault,
    sandboxCwd: join(import.meta.dir, "sandbox-root-not-created"),
    logger: {
      warn: (_fields: unknown, msg: string) => warnings.push(msg),
      info: () => {},
      error: () => {},
      debug: () => {},
    } as unknown as MeshSpawnContext["logger"],
    clearLazyIdle: () => {},
    getLazyClient: () => undefined,
    setLazyClient: () => {
      spawned += 1;
    },
    bumpToolsEpoch: () => {},
    scheduleLazyDisconnect: () => {},
  });
  return { spawned, warnings };
}

test("an http api_base on another machine starts no connector and says why", async () => {
  const { spawned, warnings } = await spawnWith("http://git.corp.example/api/v4");
  expect(spawned).toBe(0);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("must be https");
  expect(warnings[0]).not.toContain("git.corp.example");
});

test.each([["https://git.corp.example/api/v4"], ["http://localhost:8080/api/v4"]])(
  "%s starts the connector",
  async (base) => {
    expect(await spawnWith(base)).toEqual({ spawned: 1, warnings: [] });
  },
);
