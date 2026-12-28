import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FIRST_PARTY_MANIFESTS } from "./first-party-manifests.ts";

describe("the first-party manifest table", () => {
  // The table is spread together from several `*-manifests.ts` files, and a spread overrides an
  // earlier entry of the same name without a type error: a second policy for a service would
  // silently replace the first.
  test("no service is declared twice across the files it is assembled from", () => {
    const declared = readdirSync(import.meta.dir)
      .filter((f) => f.endsWith("-manifests.ts"))
      .flatMap((f) => [
        ...readFileSync(join(import.meta.dir, f), "utf8").matchAll(
          /^ {2}([a-z0-9_]+): (?:baseManifest|manifest)\(/gm,
        ),
      ])
      .map((m) => m[1] as string);
    expect(declared.sort()).toEqual(Object.keys(FIRST_PARTY_MANIFESTS).sort());
  });
});
