// Static rule D26(c) (invariant I35): the step that builds a browser lane from an attached page is
// named only by the driver, as `openBrowserLane` itself is confined.
import { describe, expect, test } from "bun:test";
import type { FileEntry } from "./_shared.ts";
import { checkDriverImportConfinement } from "./actuation-embedding-registry.ts";

const LANES = "packages/gateway/src/computer-use/cu-lanes/";
const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
const rules = (f: FileEntry): string[] =>
  checkDriverImportConfinement([f]).map((v) => `${v.rule} ${v.file}`);

describe("D26(c) covers createBrowserLane", () => {
  test("the driver and its lane module may name it", () => {
    for (const path of [`${LANES}browser.ts`, `${LANES}browser/lane.ts`]) {
      expect(rules(file(path, "createBrowserLane(page);"))).toEqual([]);
    }
  });

  test("any other module naming it is reported, inside the lanes folder too", () => {
    for (const path of [`${LANES}browser/launch.ts`, "packages/gateway/src/engine/agent.ts"]) {
      expect(rules(file(path, "createBrowserLane(page);"))).toEqual([
        `D26-lane-constructor ${path}`,
      ]);
    }
  });
});
