import { describe, expect, test } from "bun:test";
import { runExtensionInfoRemote } from "./extension-registry-cmds.ts";
import { harness } from "./testing/extension-registry-cmds.test-helpers.ts";

describe("nimbus extension info --remote", () => {
  test("an ambiguity error is printed and exits 1", async () => {
    const h = harness(() => {
      throw new Error("ERR_REGISTRY_AMBIGUOUS: carried by main, second");
    });
    expect(await runExtensionInfoRemote("acme.tool", undefined, false, h.deps)).toBe(1);
    expect(h.stderr()).toContain("main, second");
    expect(h.calls[0]?.params).toEqual({ id: "acme.tool" });
  });

  test("prints publisher fingerprint and the newest version's permissions", async () => {
    const h = harness(() => ({
      registry: "main",
      id: "acme.tool",
      publisherId: "acme",
      publisherFingerprint: "f".repeat(32),
      versions: [
        {
          version: "1.0.0",
          channel: "stable",
          publishedAt: "2026-10-01T00:00:00Z",
          packageSizeBytes: 10,
          permissions: { network: ["api.example.com"], filesystem: { read: [], write: [] } },
        },
      ],
    }));
    expect(await runExtensionInfoRemote("acme.tool", "main", false, h.deps)).toBe(0);
    expect(h.calls[0]?.params).toEqual({ id: "acme.tool", registry: "main" });
    expect(h.stdout()).toContain("f".repeat(32));
    expect(h.stdout()).toContain("api.example.com");
    expect(h.stdout()).toContain("Unverified publisher");
    expect(h.stdout()).toContain("Provenance: none");
  });

  // The object the gateway test (`registry-rpc.info-permissions.test.ts`, "info shows permissions") asserted.
  const REMOTE_ACCESS = {
    networkReach: "not known here (the sandbox is not available to ask)",
    fileAccess: "reads none · writes none (not checked here)",
    canRunHere: null,
    checked: false,
  };
  const remoteAnswer = (access: unknown) => () => ({
    registry: "main",
    id: "acme.tool",
    publisherId: "acme",
    publisherFingerprint: "f".repeat(32),
    versions: [
      {
        version: "1.0.0",
        channel: "stable",
        publishedAt: "2026-10-01T00:00:00Z",
        packageSizeBytes: 10,
        permissions: { network: ["api.example.com"], filesystem: { read: [], write: [] } },
        ...(access === undefined ? {} : { access }),
      },
    ],
  });

  test("prints reach and files beside the declared permissions, escaped", async () => {
    const h = harness(
      remoteAnswer({
        ...REMOTE_ACCESS,
        fileAccess: "reads /a\u001b[2J\nReach on this machine: forged",
      }),
    );
    expect(await runExtensionInfoRemote("acme.tool", "main", false, h.deps)).toBe(0);
    const lines = h.stdout().split("\n");
    expect(lines.filter((l) => l.startsWith("Reach on this machine: "))).toEqual([
      `Reach on this machine: ${REMOTE_ACCESS.networkReach}`,
    ]);
    expect(lines.filter((l) => l.startsWith("Files: "))).toHaveLength(1);
    expect(h.stdout()).not.toContain("\u001b");
    expect(h.stdout()).toContain("network:    api.example.com");
  });

  test("a remote info never prints a pass when the own-files check could not run", async () => {
    const h = harness(
      remoteAnswer({
        networkReach: "network access to api.example.com",
        fileAccess: "reads /a · writes none",
        canRunHere: true,
        checked: true,
      }),
    );
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    expect(h.stdout()).toContain("Files: reads /a · writes none");
    expect(h.stdout()).not.toMatch(/can run|will run|runs here/i);
  });

  test("an older gateway sends no access and no reach line prints", async () => {
    const h = harness(remoteAnswer(undefined));
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    expect(h.stdout()).not.toContain("Reach on this machine");
    expect(h.stdout()).not.toContain("Files:");
  });

  test("--json carries the access object", async () => {
    const h = harness(remoteAnswer(REMOTE_ACCESS));
    await runExtensionInfoRemote("acme.tool", "main", true, h.deps);
    expect(JSON.parse(h.stdout()).versions[0].access).toEqual(REMOTE_ACCESS);
  });

  // The texts the gateway test (`registry-rpc.info-quality.test.ts`, "info states who tested the
  // newest version, its history and its checks") asserted for a scored newest version.
  const GATEWAY_EVIDENCE = {
    baseline: {
      state: "checked",
      passed: true,
      tools: 3,
      checkedBy: "main",
      text: "starts and lists 3 valid tools (checked by main)",
    },
    tested: {
      state: "scored",
      score: 66,
      cases: 3,
      passed: 2,
      measuredBy: "main",
      text: "2 of 3 cases passed (66/100), tests by the publisher, measured by main; tests ran with no network",
    },
    history: {
      state: "known",
      firstPublished: "2026-10-01T00:00:00.000Z",
      versions: 2,
      recordedBy: "main",
      text: "first published 2026-10-01 (31 days ago) · 2 versions (recorded by main)",
    },
    checked: { state: "none", text: "no checks published" },
  };
  // The gateway's `evidenceFor` for a registry whose newest listed version is a beta
  // (`registry-rpc.info-quality.test.ts`, "the evidence names the version and channel it describes").
  const GATEWAY_EVIDENCE_FOR = { version: "2.0.0-beta.1", channel: "beta" };
  const evidenceAnswer = (evidence: unknown, evidenceFor?: unknown) => () => ({
    ...remoteAnswer(REMOTE_ACCESS)(),
    provenance: null,
    ...(evidence === undefined ? {} : { evidence }),
    ...(evidenceFor === undefined ? {} : { evidenceFor }),
  });

  test("a line above Reach and Files names the version and channel the evidence describes", async () => {
    const h = harness(evidenceAnswer(GATEWAY_EVIDENCE, GATEWAY_EVIDENCE_FOR));
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    const out = h.stdout();
    const label = "Evidence for 2.0.0-beta.1 (newest listed, channel beta):\n";
    expect(out).toContain(label);
    expect(out.indexOf(label)).toBeLessThan(out.indexOf("Reach on this machine: "));
  });

  test("a hostile version or channel in evidenceFor stays on one line", async () => {
    const h = harness(
      evidenceAnswer(GATEWAY_EVIDENCE, {
        version: "1.0.0\u001b[2J\nTested: forged",
        channel: "beta",
      }),
    );
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    expect(h.stdout()).not.toContain("\u001b");
    const lines = h.stdout().split("\n");
    expect(lines.filter((l) => l.startsWith("Tested: forged"))).toEqual([]);
  });

  test("an older gateway sends no evidenceFor and no Evidence for line prints", async () => {
    const h = harness(evidenceAnswer(GATEWAY_EVIDENCE));
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    expect(h.stdout()).not.toContain("Evidence for");
  });

  test("prints Tested, History and Checked between Provenance and Versions, after Reach and Files", async () => {
    const h = harness(evidenceAnswer(GATEWAY_EVIDENCE));
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    const out = h.stdout();
    const at = (label: string) => out.indexOf(label);
    const order = [
      "Reach on this machine: ",
      "Files: ",
      "Publisher: ",
      "Provenance: ",
      "Baseline: ",
      "Tested: ",
      "History: ",
      "Checked: ",
      "Versions:",
      "Permissions (newest",
    ].map(at);
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).toContain("Baseline: starts and lists 3 valid tools (checked by main)\n");
    expect(out).toContain(`Tested: ${GATEWAY_EVIDENCE.tested.text}\n`);
    expect(out).toContain(`History: ${GATEWAY_EVIDENCE.history.text}\n`);
    expect(out).toContain("Checked: no checks published\n");
  });

  test("a hostile baseline text stays on one line", async () => {
    const h = harness(
      evidenceAnswer({
        ...GATEWAY_EVIDENCE,
        baseline: { ...GATEWAY_EVIDENCE.baseline, text: "fine\u001b[2J\nBaseline: forged" },
      }),
    );
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    const lines = h.stdout().split("\n");
    expect(lines.filter((l) => l.startsWith("Baseline: "))).toHaveLength(1);
    expect(h.stdout()).not.toContain("\u001b");
  });

  test("a hostile evidence text stays on one line", async () => {
    const h = harness(
      evidenceAnswer({
        ...GATEWAY_EVIDENCE,
        tested: { ...GATEWAY_EVIDENCE.tested, text: "fine\u001b[2J\nChecked: forged" },
      }),
    );
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    const lines = h.stdout().split("\n");
    expect(lines.filter((l) => l.startsWith("Checked: "))).toEqual([
      "Checked: no checks published",
    ]);
    expect(h.stdout()).not.toContain("\u001b");
  });

  test("an older gateway sends no evidence and none of the four labels print", async () => {
    const h = harness(evidenceAnswer(undefined));
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    expect(h.stdout()).not.toMatch(/^(Baseline|Tested|History|Checked): /m);
  });

  test("names the newest version's registry-verified provenance; a malformed one is none (PR 4c)", async () => {
    const answer = (provenance: unknown) => () => ({
      registry: "main",
      id: "acme.tool",
      publisherId: "acme",
      publisherFingerprint: "f".repeat(32),
      provenance,
      versions: [],
    });
    const good = harness(
      answer({
        sourceRepository: "acme/tool",
        commit: "c".repeat(40),
        workflow: ".github/workflows/release.yml@refs/tags/v1.0.0",
        runner: "self-hosted",
        verifiedAt: "2026-10-01T00:00:00Z",
      }),
    );
    await runExtensionInfoRemote("acme.tool", "main", false, good.deps);
    expect(good.stdout()).toContain(
      "Provenance verified by main: built from acme/tool at cccccccccccc by .github/workflows/release.yml@refs/tags/v1.0.0 on a self-hosted runner",
    );
    const bad = harness(answer({ sourceRepository: "acme/tool" }));
    await runExtensionInfoRemote("acme.tool", "main", false, bad.deps);
    expect(bad.stdout()).toContain("Provenance: none");
  });

  test("prints License and Funding after the provenance line", async () => {
    const h = harness(() => ({
      registry: "main",
      id: "acme.tool",
      publisherId: "acme",
      publisherFingerprint: "f".repeat(32),
      provenance: null,
      license: "Apache-2.0",
      funding: [{ url: "https://github.com/sponsors/a" }],
      versions: [],
    }));
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    const lines = h.stdout().split("\n");
    const prov = lines.findIndex((l) => l.startsWith("Provenance"));
    expect(lines.slice(prov + 1, prov + 4)).toEqual([
      "License: Apache-2.0",
      "Funding:",
      "  1. https://github.com/sponsors/a",
    ]);
  });

  test("names a verified publisher and its verification date (R6)", async () => {
    const h = harness(() => ({
      registry: "main",
      id: "acme.tool",
      publisherId: "acme",
      publisherFingerprint: "f".repeat(32),
      verifiedPublisher: { github: "acme-dev", verifiedAt: "2026-10-20T00:00:00Z" },
      versions: [],
    }));
    await runExtensionInfoRemote("acme.tool", "main", false, h.deps);
    expect(h.stdout()).toContain("Verified publisher: @acme-dev (verified 2026-10-20)");
  });
});
