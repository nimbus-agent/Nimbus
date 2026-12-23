import { expect, test } from "bun:test";

import { encodeNimbusJsonCursor } from "../nimbus-json-cursor.ts";
import { decodeTrivyRepoReads, encodeTrivyRepoReads } from "./trivy-read-repos.ts";

test("what a pass read survives the cursor", () => {
  const reads = [
    { name: "github:acme/pay", whole: true },
    { name: "trivy:/w/web", whole: false },
  ];
  expect(decodeTrivyRepoReads(encodeTrivyRepoReads(reads))).toEqual(reads);
});

test("an entry that names no repository is left out, and only `true` counts as read whole", () => {
  const repos = [null, 7, "github:acme/pay", {}, { name: 1, whole: true }, { name: "a", whole: 1 }];
  expect(decodeTrivyRepoReads(encodeNimbusJsonCursor("nimbus-trivy1:", { repos }))).toEqual([
    { name: "a", whole: false },
  ]);
});
