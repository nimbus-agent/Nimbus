import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAzureDevopsConfig, readAzureDevopsConfig } from "./azure-devops-toml.ts";
import { resetLayeredConfigsForTests } from "./layered-config.ts";
import { mergeLayerDocs, parseLayerDoc } from "./layered-merge.ts";
import { checkPackFragment } from "./pack-settable.ts";

const read = (text: string) =>
  readAzureDevopsConfig(
    mergeLayerDocs([parseLayerDoc({ kind: "base", id: "base", path: "/x" }, text)]).sections,
  );
const main = (line: string) => `[azure_devops]\n${line}\n`;
const MANY = Array.from({ length: 201 }, (_, i) => `"P${String(i)}"`).join(", ");

describe("[azure_devops]", () => {
  test("without a list every project is read", () => {
    expect(read("[deps]\nwatch_threshold = 0.5\n")).toEqual({ projects: null });
    expect(read("[azure_devops]\n")).toEqual({ projects: null });
  });

  test("reads the names as they are written", () => {
    expect(read(main('projects = ["Payments", "Web & Shop", "Zahlungsverkehr"]'))).toEqual({
      projects: ["Payments", "Web & Shop", "Zahlungsverkehr"],
    });
  });

  test.each([
    ["an empty list", main("projects = []"), /projects must name at least one project/],
    ["one name without a list", main('projects = "Payments"'), /projects must be a list/],
    ["an empty name", main('projects = [" "]'), /projects: " " is not a project name/],
    ["a name that is too long", main(`projects = ["${"a".repeat(65)}"]`), /is not a project name/],
    ["a character Azure DevOps forbids", main('projects = ["Web/Shop"]'), /is not a project name/],
    ["a name that is only dots", main('projects = [".."]'), /is not a project name/],
    ["a line break in a name", main('projects = ["Web\\nShop"]'), /is not a project name/],
    ["a repeat in another case", main('projects = ["Web", "WEB"]'), /WEB is listed twice/],
    ["more than 200", main(`projects = [${MANY}]`), /projects: at most 200/],
    ["an unknown key", main('project = "Web"'), /unknown key "project"/],
    ["a sub-table", "[azure_devops.web]\nx = 1\n", /only one \[azure_devops\] table/],
  ])("refuses the section for %s", (_name, text, message) => {
    expect(() => read(text)).toThrow(message);
  });

  test("a role pack cannot set it", () => {
    expect(JSON.stringify(checkPackFragment(main('projects = ["Web"]'), () => []))).toContain(
      "azure_devops",
    );
  });
});

describe("loadAzureDevopsConfig", () => {
  const dirs: string[] = [];
  afterEach(() => {
    resetLayeredConfigsForTests();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const load = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-ado-toml-"));
    dirs.push(dir);
    writeFileSync(join(dir, "nimbus.toml"), text);
    return loadAzureDevopsConfig(dir);
  };

  test("a broken list is an error of its own, not 'every project'", () => {
    expect(load(main('projects = ["Web"]'))).toEqual({ kind: "ok", config: { projects: ["Web"] } });
    expect(load(main("projects = []"))).toEqual({
      kind: "error",
      message: "[azure_devops].projects must name at least one project",
    });
  });
});
