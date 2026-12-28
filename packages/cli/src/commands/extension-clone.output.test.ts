import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runExtensionClone } from "./extension-clone.ts";
import {
  baseManifest,
  ESC,
  FINGERPRINT,
  readJson,
  reply,
  setupExtensionCloneTests,
} from "./testing/extension-clone.test-helpers.ts";

const fixture = setupExtensionCloneTests();
const { stage, harness } = fixture;

describe("nimbus extension clone", () => {
  test.each([
    [
      "absent",
      undefined,
      "License: not declared",
      "Warning: no licence is declared; make sure the licence lets you modify and redistribute this code.",
    ],
    [
      "malformed",
      "MIT AND",
      "License: (invalid, ignored)",
      "Warning: the declared licence is malformed; make sure the licence lets you modify and redistribute this code.",
    ],
    [
      "non-OSI",
      "MIT OR LicenseRef-acme OR Proprietary-X",
      "License: MIT OR LicenseRef-acme OR Proprietary-X",
      "Warning: LicenseRef-acme, Proprietary-X is not an OSI-approved licence id; make sure the licence lets you modify and redistribute this code.",
    ],
  ])("licence %s warns", async (_label, license, licenseLine, warning) => {
    const manifest = baseManifest("acme/tool");
    if (license === undefined) delete manifest["license"];
    else manifest["license"] = license;
    const s = await stage(manifest);
    const h = harness({ reply: reply(s) });
    expect(await runExtensionClone(["acme/tool"], h.deps)).toBe(0);
    expect(h.out()).toContain(`${licenseLine}\n`);
    expect(h.out()).toContain(`${warning}\n`);
  });

  test("no repository prints the built-JavaScript note; unverified publisher", async () => {
    const manifest = baseManifest("acme/tool");
    delete manifest["repository"];
    const s = await stage(manifest);
    const h = harness({ reply: reply(s, { verifiedPublisher: null }) });
    expect(await runExtensionClone(["acme/tool"], h.deps)).toBe(0);
    expect(h.out()).toContain(
      "This copy is built JavaScript (dist/); the package names no source repository.",
    );
    expect(h.out()).toContain(`(key ${FINGERPRINT}), Unverified publisher`);
    const notes = readFileSync(join(fixture.cwd, "tool", "CLONED_FROM.md"), "utf8");
    expect(notes).not.toContain("github.com");
  });

  test("reply strings are printed cleaned", async () => {
    const s = await stage(baseManifest("acme/tool"));
    const h = harness({
      reply: reply(s, {
        registry: `ma${ESC}[2Jin`,
        publisherId: `acme${ESC}-pub`,
        verifiedPublisher: { github: `ac${ESC}me`, verifiedAt: "2026-10-01T00:00:00.000Z" },
      }),
    });
    expect(await runExtensionClone(["acme/tool"], h.deps)).toBe(0);
    expect(h.out()).not.toContain(ESC);
    expect(h.out()).toContain("from ma[2Jin into");
    expect(h.out()).toContain("Original publisher: acme-pub");
    expect(h.out()).toContain("Verified publisher: @acme");
    expect(readFileSync(join(fixture.cwd, "tool", "CLONED_FROM.md"), "utf8")).not.toContain(ESC);
  });

  test("--json prints the shape", async () => {
    const manifest = baseManifest("acme/tool");
    manifest["license"] = "LicenseRef-acme";
    const s = await stage(manifest);
    const h = harness({ reply: reply(s) });
    const into = join(fixture.tmp, "j");
    expect(
      await runExtensionClone(
        ["acme/tool", "--json", "--into", into, "--publisher", "bob"],
        h.deps,
      ),
    ).toBe(0);
    const j = JSON.parse(h.out()) as Record<string, unknown>;
    expect(j).toEqual({
      id: "acme/tool",
      version: "1.2.3",
      registry: "main",
      into,
      publisherId: "acme-pub",
      keyFingerprint: FINGERPRINT,
      verifiedPublisher: { github: "acme", verifiedAt: "2026-10-01T00:00:00.000Z" },
      license: "LicenseRef-acme",
      licenseWarning: "LicenseRef-acme is not an OSI-approved licence id",
      repository: "acme/tool",
      newId: "bob/tool",
      fundingRemoved: false,
    });
  });

  test("--publisher removes the original publisher's funding and says so", async () => {
    const manifest = baseManifest("acme/tool");
    manifest["funding"] = [{ url: "https://github.com/sponsors/acme" }];
    const s = await stage(manifest);
    const h = harness({ reply: reply(s) });
    expect(await runExtensionClone(["acme/tool", "--publisher", "bob"], h.deps)).toBe(0);
    const m = readJson(join(fixture.cwd, "tool", "nimbus.extension.json"));
    expect(m["funding"]).toBeUndefined();
    const out = h.out();
    expect(out).toContain(
      "Source: https://github.com/acme/tool\nFunding links were removed; add your own before you publish.\n",
    );
  });

  test("--publisher --json reports fundingRemoved true", async () => {
    const manifest = baseManifest("acme/tool");
    manifest["funding"] = [{ url: "https://github.com/sponsors/acme" }];
    const s = await stage(manifest);
    const h = harness({ reply: reply(s) });
    expect(await runExtensionClone(["acme/tool", "--json", "--publisher", "bob"], h.deps)).toBe(0);
    expect((JSON.parse(h.out()) as Record<string, unknown>)["fundingRemoved"]).toBe(true);
    expect(readJson(join(fixture.cwd, "tool", "nimbus.extension.json"))["funding"]).toBeUndefined();
  });

  test("without --publisher the funding is kept and nothing is said", async () => {
    const manifest = baseManifest("acme/tool");
    manifest["funding"] = [{ url: "https://github.com/sponsors/acme" }];
    const s = await stage(manifest);
    const h = harness({ reply: reply(s) });
    expect(await runExtensionClone(["acme/tool", "--json"], h.deps)).toBe(0);
    expect((JSON.parse(h.out()) as Record<string, unknown>)["fundingRemoved"]).toBe(false);
    expect(readJson(join(fixture.cwd, "tool", "nimbus.extension.json"))["funding"]).toEqual([
      { url: "https://github.com/sponsors/acme" },
    ]);
  });

  test("a --publisher clone with no funding says nothing about it", async () => {
    const s = await stage(baseManifest("acme/tool"));
    const h = harness({ reply: reply(s) });
    expect(await runExtensionClone(["acme/tool", "--publisher", "bob"], h.deps)).toBe(0);
    expect(h.out()).not.toContain("Funding links");
  });

  test("--json with no publisher, licence or repository gives nulls", async () => {
    const manifest = baseManifest("acme/tool");
    delete manifest["repository"];
    const s = await stage(manifest);
    const h = harness({ reply: reply(s, { verifiedPublisher: null }) });
    expect(await runExtensionClone(["acme/tool", "--json"], h.deps)).toBe(0);
    const j = JSON.parse(h.out()) as Record<string, unknown>;
    expect(j["licenseWarning"]).toBeNull();
    expect(j["repository"]).toBeNull();
    expect(j["newId"]).toBeNull();
    expect(j["verifiedPublisher"]).toBeNull();
    expect(j["license"]).toBe("MIT");
  });
});
