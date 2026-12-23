// Static rule D56 (Phase 12 Wave 4, invariant I70): the doors of the supply-chain evidence.
import { describe, expect, test } from "bun:test";
import { checkSupplyChain } from "./supply-chain.ts";

const G = "packages/gateway/src/";
const erase = "eraseSupplyChainForService(db, id);";
const clean = [
  {
    relPath: `${G}supplychain/fetch.ts`,
    contents: 'const h = "https://pypi.org"; deps.fetch(url, { redirect: "manual" });',
  },
  { relPath: `${G}commands/data-delete.ts`, contents: erase },
  { relPath: `${G}index/item-store.ts`, contents: erase },
];
const rulesWith = (path: string, contents: string): string[] =>
  checkSupplyChain([...clean, { relPath: G + path, contents }]).map((v) => v.rule);

describe("D56 - the supply-chain evidence keeps its doors", () => {
  test("a clean tree has nothing to report", () => {
    expect(checkSupplyChain(clean)).toEqual([]);
  });

  test.each([
    ["engine/x.ts", 'import { Verifier } from "@sigstore/verify";', "supply-chain-sigstore"],
    ["engine/x.ts", 'const m = await import("@sigstore/verify");', "supply-chain-sigstore"],
    ["engine/x.ts", 'const m = require("@sigstore/verify");', "supply-chain-sigstore"],
    ["engine/x.ts", 'const h = "https://registry.npmjs.org/a";', "supply-chain-host"],
    ["engine/x.ts", 'x("dgpproduction.blob.core.windows.net")', "supply-chain-host"],
    ["supplychain/sync.ts", "await fetch(url);", "supply-chain-network"],
    ["supplychain/sync.ts", "await deps.fetch(url);", "supply-chain-network"],
    ["supplychain/sync.ts", 'import http from "node:http";', "supply-chain-network"],
    ["engine/x.ts", "dbRun(db, `INSERT INTO sbom_artifact (id)`)", "supply-chain-writer"],
    ["engine/x.ts", "q('INSERT OR REPLACE INTO package_evidence')", "supply-chain-writer"],
    ["engine/x.ts", "q('update supply_repo_state set x = 1')", "supply-chain-writer"],
    ["engine/x.ts", "q('DELETE FROM \"sbom_artifact\"')", "supply-chain-writer"],
    ["engine/x.ts", "q('INSERT INTO main.sbom_artifact')", "supply-chain-writer"],
    ["engine/x.ts", 'q(\'UPDATE "main"."sbom_artifact" SET\')', "supply-chain-writer"],
    ["engine/x.ts", 'q("DELETE FROM \\"sbom_artifact\\"")', "supply-chain-writer"],
    ["agents/supply-chain.ts", 'import { x } from "../egress/a.ts";', "supply-chain-brief"],
    [
      "agents/_lib/supply-chain-facts.ts",
      'import { x } from "../../supplychain/fetch.ts";',
      "supply-chain-brief",
    ],
    ["agents/_lib/supply-chain-facts.ts", "fetch(url)", "supply-chain-network"],
    ["config/pack-settable.ts", 'const T = ["supply_chain"];', "supply-chain-pack"],
  ])("%s: %s", (path, contents, rule) => {
    expect(rulesWith(path, contents)).toEqual([rule]);
    expect(rulesWith(path, `// ${contents}`)).toEqual([]);
    expect(rulesWith(path.replace(".ts", ".test.ts"), contents)).toEqual([]);
  });

  test("the brief may read the store and its types", () => {
    const ok = 'import { readRepoStates } from "../../supplychain/store.ts";';
    expect(rulesWith("agents/_lib/supply-chain-facts.ts", ok)).toEqual([]);
  });

  test("a request that would follow a redirect, and an erasure that is gone", () => {
    const [fetches, ...erasers] = clean;
    if (fetches === undefined) throw new Error("no fetch file");
    for (const contents of [
      "deps.fetch(url, {});",
      'deps.fetch(url, { redirect: "manual" }); deps.fetch (other, {});',
      'const unused = { redirect: "manual" }; deps.fetch(url, {});',
    ]) {
      expect(checkSupplyChain([{ ...fetches, contents }, ...erasers]).map((v) => v.rule)).toEqual([
        "supply-chain-host",
      ]);
    }
    expect(checkSupplyChain([fetches]).map((v) => v.rule)).toEqual([
      "supply-chain-erase",
      "supply-chain-erase",
    ]);
  });
});
