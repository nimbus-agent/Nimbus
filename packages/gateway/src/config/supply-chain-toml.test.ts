import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLayeredConfig, resetLayeredConfigsForTests } from "./layered-config.ts";
import { mergeLayerDocs, parseLayerDoc } from "./layered-merge.ts";
import { checkPackFragment } from "./pack-settable.ts";
import { loadSupplyChainConfig, readSupplyChainConfig } from "./supply-chain-toml.ts";

const read = (text: string) =>
  readSupplyChainConfig(
    mergeLayerDocs([parseLayerDoc({ kind: "base", id: "base", path: "/x" }, text)]).sections,
  );
const NOTHING = { repos: [], registries: false, privatePackages: [], licenseRule: undefined };

describe("[supply_chain]", () => {
  test("nothing is listed, and no registry is asked, until the owner says so", () => {
    expect(read("[deps]\nwatch_threshold = 0.5\n")).toEqual(NOTHING);
    expect(read("[supply_chain]\n# later\n")).toEqual(NOTHING);
  });

  test("reads every key; repositories are kept in lower case", () => {
    const text = `[supply_chain]
repos = ["Acme/API", "acme/web"] # two
registries = true
private_packages = ["@acme/*", "acme_core"]
license_deny = ["AGPL-3.0-*", "GPL-2.0-only WITH Classpath-exception-2.0"]
`;
    expect(read(text)).toEqual({
      repos: ["acme/api", "acme/web"],
      registries: true,
      privatePackages: ["@acme/*", "acme_core"],
      licenseRule: {
        kind: "deny",
        ids: ["AGPL-3.0-*", "GPL-2.0-only WITH Classpath-exception-2.0"],
      },
    });
    expect(read('[supply_chain]\nlicense_allow = ["MIT"]').licenseRule).toEqual({
      kind: "allow",
      ids: ["MIT"],
    });
  });

  test("one `*` or `+` may end a licence id, never two, and never an alternative mark", () => {
    for (const id of ["MPL-2.0+", "LGPL-*", "GPL-2.0+ WITH Classpath-exception-2.0"]) {
      expect(read(`[supply_chain]\nlicense_deny = ["${id}"]`).licenseRule?.ids).toEqual([id]);
    }
    for (const id of ["MPL-2.0++", "MPL-2.0*+", "MPL-2.0|", "+"]) {
      expect(() => read(`[supply_chain]\nlicense_deny = ["${id}"]`)).toThrow("is not an SPDX");
    }
  });

  test("anything wrong refuses the whole section", () => {
    const refused: ReadonlyArray<readonly [string, string]> = [
      ['repos = "acme/api"', "must be a list"],
      ['repos = ["acme"]', "is not an owner/name"],
      ['repos = ["acme/api", "ACME/api"]', "listed twice"],
      [`repos = [${Array.from({ length: 21 }, (_, i) => `"a/r${String(i)}"`).join(", ")}]`, "20"],
      ['registries = "yes"', "true or false"],
      ['private_packages = ["a b"]', "is not a package name"],
      ['license_deny = ["MIT"]\nlicense_allow = ["ISC"]', "not both"],
      ['license_deny = ["MIT OR ISC"]', "is not an SPDX"],
      ['private_package = ["@acme/*"]', 'unknown key "private_package"'],
      ["registries", "not a key = value line"],
      ["repos = [", ""],
    ];
    for (const [body, message] of refused) {
      expect(() => read(`[supply_chain]\n${body}\n`)).toThrow(message);
    }
    expect(() => read("[[supply_chain]]\nregistries = true\n")).toThrow("only one");
    expect(() => read("[supply_chain.npm]\nregistries = true\n")).toThrow("only one");
    expect(() => read("[supply_chain\nregistries = true\n")).toThrow("malformed section header");
  });

  test("a refusal is returned and recorded, never a partial config", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-supply-"));
    try {
      writeFileSync(join(dir, "nimbus.toml"), '[supply_chain]\nrepos = ["acme/api", "x"]\n');
      expect(loadSupplyChainConfig(dir)).toMatchObject({ kind: "error" });
      expect(getLayeredConfig(dir).sectionFallback("supply_chain")).toContain("refused: ");
    } finally {
      resetLayeredConfigsForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a role pack cannot set it", () => {
    expect(
      JSON.stringify(checkPackFragment("[supply_chain]\nregistries = true\n", () => [])),
    ).toContain("not pack-settable");
  });
});
