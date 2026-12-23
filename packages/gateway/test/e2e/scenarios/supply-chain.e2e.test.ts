import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { service } from "../../../src/agents/_lib/__fixtures__/deps-seed.ts";
import { freshDb } from "../../../src/agents/_lib/__fixtures__/security-seed.ts";
import {
  SIGNED,
  seedChange,
  seedComponent,
  seedFile,
  seedSupplyChain,
} from "../../../src/agents/_lib/__fixtures__/supply-chain-seed.ts";
import type { SupplyChainBrief } from "../../../src/agents/_lib/supply-chain-types.ts";
import { dispatchAgentsRpc } from "../../../src/ipc/agents-rpc.ts";

const CONFIG = `[supply_chain]
repos = ["acme/api"]
registries = true
license_deny = ["SSPL-1.0"]
`;

test("nimbus supply-chain my-service: changes, attestation gaps and license violations of 5,000 packages in under 15 s, with no egress row", async () => {
  const db = freshDb();
  service(db, "my-service", ["github:acme/api"]);
  const version = (i: number): string => `1.0.${String(i)}`;
  seedSupplyChain(db, {
    components: Array.from({ length: 5000 }, (_, i) =>
      seedComponent(`p${String(i)}`, version(i), {
        licenseDeclared: i % 100 === 0 ? "SSPL-1.0" : "MIT OR Apache-2.0",
      }),
    ),
    changes: Array.from({ length: 1000 }, (_, i) =>
      seedChange(i % 2 === 0 ? "removed" : "added", `p${String(i >> 1)}`, version(i)),
    ),
    files: [seedFile("api.tgz", SIGNED), seedFile("api.zip")],
    evidence: { "pkg:npm/p0@1.0.0": { state: "attested" }, "pkg:npm/p0@1.0.1": {} },
  });
  const configDir = mkdtempSync(join(tmpdir(), "nimbus-supply-e2e-"));
  writeFileSync(join(configDir, "nimbus.toml"), CONFIG, "utf8");

  const seen: { method: string; params: unknown }[] = [];
  const start = performance.now();
  await dispatchAgentsRpc(
    "agents.supplyChain",
    { target: "my-service" },
    {
      db,
      configDir,
      notify: (method, params) => seen.push({ method, params }),
      caller: { clientId: "c1", kind: "cli" },
    },
  );
  while (seen.length === 0 && performance.now() - start < 15_000) await Bun.sleep(10);
  expect(performance.now() - start).toBeLessThan(15_000);
  expect(seen.map((s) => s.method)).toEqual(["supplyChain.briefReady"]);

  const [first] = seen;
  if (first === undefined) throw new Error("no notification arrived");
  const { brief, findings } = first.params as { brief: string; findings: SupplyChainBrief };
  const [part] = findings.parts;
  expect(part?.changes).toMatchObject({ total: 500, changed: 500 });
  expect(part?.packages?.total).toBe(5000);
  expect(part?.licenses?.violates.total).toBe(50);
  expect(brief).toContain("1 of 2 release files signed");
  expect(brief).toContain("- no attestation: api.zip");
  expect(brief).toContain("**check** p0 1.0.0 → 1.0.1 (npm): the earlier version was attested");
  expect(db.query("SELECT COUNT(*) AS n FROM egress_ledger").get()).toEqual({ n: 0 });

  db.close();
  rmSync(configDir, { recursive: true, force: true });
}, 30_000);
