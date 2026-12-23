/**
 * I70 (Phase 12 Wave 4): "signed" is only ever a checked signature, from GitHub's own workflow
 * identity, for the repository the owner listed and in the public log; and a package name goes to a
 * registry only when the owner turned that on, after its row in the egress ledger. The static half
 * is D56.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { checkSupplyChain } from "../../../../scripts/structure-audit/invariants/supply-chain.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { LOCAL_ONLY_SYNTHESIS_METHODS } from "../agents/_lib/agent-synthesis-runner.ts";
import { dbRun } from "../db/write.ts";
import { EXTERNAL_AGENT_NAMES } from "../ipc/agents-rpc.ts";
import { checkLanMethodAllowed } from "../ipc/lan-rpc.ts";
import { eraseSupplyChainForService, readRepoStates } from "../supplychain/store.ts";
import {
  BUNDLE_URL,
  type Harness,
  harness,
  reply,
  URLS,
} from "../supplychain/testing/supply-chain-sync.test-helpers.ts";

let h: Harness | undefined;
afterEach(() => h?.db.close());

const signed = (x: Harness) => x.rows("SELECT is_signed, state FROM sbom_artifact");
const askedRegistry = (x: Harness) => x.urls().some((u) => /npmjs|pypi/.test(u));

describe("I70: signed means a checked signature for the listed repository", () => {
  test("a real attestation of this repository's file is signed", async () => {
    h = harness();
    await h.sync();
    expect(signed(h)).toEqual([{ is_signed: 1, state: "verified" }]);
  });

  test("the same one for another repository, or an altered one, is not", async () => {
    h = harness({ repos: ["cli/other"] });
    for (const [url, answer] of Object.entries(h.answers)) {
      h.answers[url.replace("/cli/cli", "/cli/other")] = answer;
    }
    await h.sync();
    expect(signed(h)).toEqual([{ is_signed: 0, state: "unverified" }]);
    h.db.close();
    h = harness();
    h.answers[BUNDLE_URL] = reply({ mediaType: "x" });
    await h.sync();
    expect(signed(h)).toEqual([{ is_signed: 0, state: "unverified" }]);
  });

  test("the database refuses a signed row that was not verified and logged", async () => {
    h = harness();
    await h.sync();
    const { db } = h;
    for (const change of ["state = 'unverified'", "logged = 0"]) {
      expect(() => dbRun(db, `UPDATE sbom_artifact SET ${change}`)).toThrow("CHECK");
    }
  });
});

describe("I70: a package name leaves only by the owner's setting and after its row", () => {
  test("off by default in effect: no registry is asked", async () => {
    h = harness({ registries: false });
    await h.sync();
    expect(askedRegistry(h)).toBe(false);
  });

  test("the row is there when the first request goes out, and no row means no request", async () => {
    h = harness();
    const x = h;
    let rows: string[] = [];
    const npm = x.answers[URLS.npm] ?? reply({}, 404);
    x.answers[URLS.npm] = () => {
      rows = [...x.ledger];
      return npm();
    };
    await x.sync();
    expect(rows).toEqual(["npm_registry"]);
    x.db.close();
    h = harness();
    h.options.ledgerFails = true;
    await h.sync();
    expect(askedRegistry(h)).toBe(false);
  });
});

test("I70: one call erases everything, for the service and for GitHub's own removal", async () => {
  h = harness();
  await h.sync();
  eraseSupplyChainForService(h.db, "jira");
  expect(readRepoStates(h.db)).toHaveLength(1);
  eraseSupplyChainForService(h.db, "supply_chain");
  for (const t of [
    "supply_repo_state",
    "sbom_artifact",
    "sbom_component",
    "sbom_change",
    "package_evidence",
  ]) {
    expect(h.rows(`SELECT * FROM ${t}`)).toEqual([]);
  }
});

test("I70 (d): the brief is the owner's alone, on every door", async () => {
  expect(EXTERNAL_AGENT_NAMES).not.toContain("supplyChain");
  expect(LOCAL_ONLY_SYNTHESIS_METHODS.has("agents.supplyChain")).toBe(true);
  expect(() =>
    checkLanMethodAllowed("agents.supplyChain", { peerId: "p", writeAllowed: true }),
  ).toThrow(/not callable over LAN/);
  const handler = await read("packages/gateway/src/ipc/agents-rpc/handlers-supply-chain.ts");
  const body = handler.slice(handler.indexOf("export async function handleSupplyChain"));
  const kind = body.search(/^ {2}if \(ctx\.caller === undefined \|\| !isOwnerWriteKind\(/m);
  const params = body.search(/^ {2}const .*requireSupplyChainParams\(/m);
  expect(kind).toBeGreaterThan(-1);
  expect(params).toBeGreaterThan(kind);
  expect(body).not.toMatch(/runner/i);
});

test("I70 (D56): the real modules keep their doors", async () => {
  const paths = [
    "supplychain/fetch.ts",
    "supplychain/sync.ts",
    "supplychain/github-steps.ts",
    "supplychain/registry-step.ts",
    "agents/supply-chain.ts",
    "agents/_lib/supply-chain-queries.ts",
    "agents/_lib/render/supply-chain.ts",
    "commands/data-delete.ts",
    "index/item-store.ts",
    "config/pack-settable.ts",
  ].map((f) => `packages/gateway/src/${f}`);
  const files = await Promise.all(
    paths.map(async (relPath) => ({ relPath, contents: await read(relPath) })),
  );
  expect(checkSupplyChain(files)).toEqual([]);
});

test("I70 (D56): the rule knows every table the store writes", async () => {
  const contents = await read("packages/gateway/src/supplychain/store.ts");
  const elsewhere = { relPath: "packages/gateway/src/engine/x.ts", contents };
  const written = checkSupplyChain([elsewhere]).filter((v) => v.rule === "supply-chain-writer");
  expect([...new Set(written.map((v) => v.snippet.split(/\s+/).at(-1)))].sort()).toEqual([
    "package_evidence",
    "sbom_artifact",
    "sbom_change",
    "sbom_component",
    "supply_repo_state",
  ]);
});
