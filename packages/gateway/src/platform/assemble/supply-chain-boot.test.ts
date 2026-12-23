// Phase 12 Wave 4 (I70): the real `createSchedulerWithMesh` registers the supply-chain sync only when
// `[supply_chain]` lists a repository, and never in a demo-rooted gateway or against the org allowlist.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildSchedulerHarness,
  type HarnessOptions,
  type SchedulerHarness,
} from "../../../test/helpers/scheduler-mesh-harness.ts";
import { syncTestContext } from "../../connectors/connector-sync-test-helpers.ts";
import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { readRepoStates, supplyChainStore } from "../../supplychain/store.ts";
import { setPaused } from "../../sync/scheduler-store.ts";
import { createMemoryVault } from "../../testing/bun-test-support.ts";
import { registerSupplyChainSyncable } from "./supply-chain-boot.ts";

const ID = "supply_chain";
const LISTED = '[supply_chain]\nrepos = ["acme/web"]\n';
let h: SchedulerHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});
const boot = async (options: HarnessOptions): Promise<SchedulerHarness> => {
  h = await buildSchedulerHarness(options);
  return h;
};
const statusOf = (s: SchedulerHarness) => s.localIndex.persistedConnectorStatuses(ID)[0];
const again = (s: SchedulerHarness) =>
  registerSupplyChainSyncable({
    syncScheduler: { register: () => undefined },
    db: s.db,
    paths: s.paths,
    isConnectorAllowed: () => true,
    vault: createMemoryVault(),
  });

describe("what registers", () => {
  test("a listed repository: the sync, once a day", async () => {
    const s = (await boot({ toml: LISTED })).out.syncScheduler.syncableFor(ID);
    expect(s?.defaultIntervalMs).toBe(24 * 60 * 60 * 1000);
  });

  test.each([
    ["no section", {}],
    ["an empty list", { toml: "[supply_chain]\nrepos = []\n" }],
    ["a section with a mistake", { toml: `${LISTED}typo = 1\n` }],
    ["a demo gateway", { toml: LISTED, demo: true }],
    ["an org policy without it", { toml: LISTED, isConnectorAllowed: (id) => id !== ID }],
  ] satisfies [string, HarnessOptions][])("%s: nothing", async (_name, options) => {
    const s = await boot(options);
    expect(s.out.syncScheduler.syncableFor(ID)).toBeUndefined();
    expect(statusOf(s)).toBeUndefined();
  });
});

test("an emptied list erases what was stored; a mistake in the section does not", async () => {
  const s = await boot({ toml: LISTED });
  const file = join(s.paths.configDir, "nimbus.toml");
  supplyChainStore(s.db, new AbortController().signal).attempt("acme/web", 1);
  writeFileSync(file, `${LISTED}typo = 1\n`);
  again(s);
  expect(readRepoStates(s.db)).toHaveLength(1);
  writeFileSync(file, "[supply_chain]\nrepos = []\n");
  again(s);
  expect(readRepoStates(s.db)).toEqual([]);
});

describe("a pause", () => {
  test("the sync's own is lifted at the next start, the owner's is not", async () => {
    const s = await boot({ toml: LISTED });
    await writeConnectorSecret(s.vault, "github", "pat", "ghp_test");
    writeFileSync(join(s.paths.configDir, "nimbus.toml"), `${LISTED}typo = 1\n`);
    await s.out.syncScheduler.forceSync(ID).catch(() => undefined);
    expect(statusOf(s)?.status).toBe("paused");
    writeFileSync(join(s.paths.configDir, "nimbus.toml"), LISTED);
    again(s);
    expect(statusOf(s)?.status).not.toBe("paused");
    setPaused(s.db, ID, true);
    again(s);
    expect(statusOf(s)?.status).toBe("paused");
  });
});

test("the gateway's shutdown stops it", async () => {
  const s = await boot({ toml: LISTED });
  expect(s.out.syncShutdowns.supplyChain).toBeDefined();
});

test("a token that became an Enterprise Server's is asked about, and nothing is sent", async () => {
  const s = await boot({ toml: LISTED });
  await writeConnectorSecret(s.vault, "github", "pat", "ghp_test");
  await writeConnectorSecret(s.vault, "github", "api_base", "https://ghe.acme.example/api/v3");
  const ctx = syncTestContext(s.db, s.vault, ID);
  let asked = 0;
  // The step before every request to GitHub: a request that got here would be refused, not sent.
  ctx.rateLimiter.acquire = async () => {
    asked += 1;
    throw new Error("GitHub was asked");
  };
  const run = () => s.out.syncScheduler.syncableFor(ID)?.sync(ctx, null);
  await run();
  expect(asked).toBe(0);
  await s.vault.delete("github.api_base");
  await expect(run()).rejects.toThrow("GitHub was asked");
});
