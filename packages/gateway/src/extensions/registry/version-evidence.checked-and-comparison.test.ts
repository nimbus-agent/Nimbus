import { describe, expect, test } from "bun:test";
import type { LivenessEntry, LivenessEntryRead } from "@nimbus-dev/registry-format";
import type { RegistryLivenessRead } from "./registry-liveness.ts";
import { entry, NOW, quality } from "./testing/version-evidence.test-helpers.ts";
import {
  checkedEvidence,
  compareVersionQuality,
  evidenceApprovalFields,
  LIVENESS_CAVEAT,
  localInstallEvidence,
  qualityUnreadable,
} from "./version-evidence.ts";

const CK = { registry: "acme-reg", starterPack: false, now: NOW };
const verified = (entry: LivenessEntryRead, nimbusVersion = "10.14.1"): RegistryLivenessRead => ({
  state: "verified",
  nimbusVersion,
  entry,
});
const found = (e: Partial<LivenessEntry> & { checkedAt?: string }): LivenessEntryRead => ({
  state: "found",
  entry: { checkedAt: "2026-10-31T08:00:00.000Z", ...e },
});

describe("checkedEvidence", () => {
  test("the fixed texts", () => {
    expect(checkedEvidence({ ...CK, liveness: { state: "none" } })).toEqual({
      state: "none",
      why: "unpublished",
      text: "no checks published",
    });
    expect(checkedEvidence({ ...CK, liveness: verified({ state: "absent" }) })).toEqual({
      state: "none",
      why: "version-absent",
      text: "no checks published for this version",
    });
    expect(checkedEvidence({ ...CK, liveness: { state: "unavailable" } })).toEqual({
      state: "unavailable",
      why: "unreadable",
      text: "no checks available",
    });
    expect(checkedEvidence({ ...CK, liveness: undefined }).text).toBe("no checks available");
    expect(checkedEvidence({ ...CK, liveness: verified({ state: "invalid" }) })).toEqual({
      state: "unavailable",
      why: "malformed-entry",
      text: "no checks available",
    });
  });
  test("a starter pack wins over a verified entry", () => {
    expect(checkedEvidence({ ...CK, starterPack: true, liveness: verified(found({})) })).toEqual({
      state: "none",
      why: "starter-pack",
      text: "not checked (a starter pack runs nothing)",
    });
  });
  test("every part, exactly", () => {
    const r = checkedEvidence({
      ...CK,
      liveness: verified(
        found({
          hosts: { declared: 3, answered: 2 },
          tests: { cases: 5, passed: 4 },
          baseline: { scorer: 1, passed: true, tools: 2 },
        }),
      ),
    });
    expect(r.text).toBe(
      "2 of 3 declared hosts answered · tests: 4 of 5 cases passed · starts and lists 2 valid tools (checked 2026-10-31, 1 day ago, with Nimbus 10.14.1, by acme-reg); does not prove the service's API is unchanged",
    );
    expect(r).toMatchObject({ state: "checked", stale: false, nimbusVersion: "10.14.1" });
  });
  test.each([
    ["run-failed", "run failed"],
    ["run-timeout", "run timed out"],
    ["sandbox-unavailable", "no sandbox"],
  ] as const)("tests failure %s", (failure, words) => {
    const r = checkedEvidence({
      ...CK,
      liveness: verified(found({ hosts: { declared: 1, answered: 0 }, tests: { failure } })),
    });
    expect(r.text).toContain(
      `no declared host answered · tests could not be run (${words}) (checked`,
    );
  });
  test("baseline failure uses the baseline wording without its suffix", () => {
    const r = checkedEvidence({
      ...CK,
      liveness: verified(
        found({ baseline: { scorer: 1, passed: false, tools: 0, failure: "listing-timeout" } }),
      ),
    });
    expect(r.text).toStartWith(
      "did not answer a tool listing in time when checked offline with no credentials (checked 2026",
    );
  });
  test("stale at 15 days, not at 14", () => {
    const at = (days: number) =>
      checkedEvidence({
        ...CK,
        now: Date.parse("2026-11-01T10:00:00Z"),
        liveness: verified(
          found({
            checkedAt: new Date(
              Date.parse("2026-11-01T10:00:00Z") - days * 86_400_000,
            ).toISOString(),
          }),
        ),
      });
    expect(at(14)).toMatchObject({ stale: false });
    expect(at(15)).toMatchObject({ stale: true });
    expect(at(15).text).toContain("15 days ago, stale, with Nimbus");
    expect(at(14).text).not.toContain("stale");
  });
  test("a future date passes through agoText", () => {
    const r = checkedEvidence({
      ...CK,
      liveness: verified(found({ checkedAt: "2026-12-01T00:00:00.000Z" })),
    });
    expect(r.text).toContain("dated in the future");
  });
  test("a registry name with a newline and a bidi control stays on one line", () => {
    const r = checkedEvidence({
      ...CK,
      registry: "evil\nChecked: fine\u202E",
      liveness: verified(found({ hosts: { declared: 1, answered: 1 } })),
    });
    expect(r.text).not.toContain("\n");
    expect(r.text).not.toContain("\u202E");
  });
  test("no text claims it works; only checked texts carry the caveat", () => {
    const entries: LivenessEntryRead[] = [
      found({}),
      found({ hosts: { declared: 2, answered: 0 } }),
      found({ tests: { cases: 1, passed: 1 } }),
      found({ tests: { failure: "run-failed" } }),
      found({ baseline: { scorer: 1, passed: true, tools: 1 } }),
      found({ baseline: { scorer: 1, passed: false, tools: 2, failure: "invalid-tool" } }),
      { state: "absent" },
      { state: "invalid" },
    ];
    const reads: (RegistryLivenessRead | undefined)[] = [
      undefined,
      { state: "none" },
      { state: "unavailable" },
      ...entries.map((e) => verified(e)),
    ];
    for (const starterPack of [false, true]) {
      for (const liveness of reads) {
        const r = checkedEvidence({ ...CK, starterPack, liveness });
        expect(r.text).not.toMatch(/\bworks?\b/i);
        if (r.state === "checked") expect(r.text.endsWith(LIVENESS_CAVEAT)).toBe(true);
        else expect(r.text).not.toContain(LIVENESS_CAVEAT);
      }
    }
  });
});

describe("compareVersionQuality", () => {
  const at = "2026-10-29T00:00:00Z";
  const cmp = (a?: unknown, b?: unknown) =>
    compareVersionQuality({ "1.0.0": entry(at, a), "2.0.0": entry(at, b) }, "1.0.0", "2.0.0");

  test("drop", () => {
    expect(cmp(quality(92, 100), quality(71, 100))).toEqual({
      state: "compared",
      from: { score: 92, cases: 100, passed: 92 },
      to: { score: 71, cases: 100, passed: 71 },
      delta: -21,
      text: "quality 92 → 71 (-21)",
    });
  });
  test("rise", () => {
    const r = cmp(quality(71, 100), quality(92, 100));
    expect(r.text).toBe("quality 71 → 92 (+21)");
    if (r.state === "compared") expect(r.delta).toBe(21);
  });
  test("same score, same cases", () => {
    expect(cmp(quality(92, 100), quality(92, 100)).text).toBe("quality unchanged at 92/100");
  });
  test("cases differ", () => {
    expect(cmp(quality(37, 40), quality(19, 20)).text).toBe(
      "quality 92/100 on 40 cases → 95/100 on 20 cases",
    );
  });
  test("same score, cases differ", () => {
    const r = cmp(quality(37, 40), quality(23, 25));
    expect(r.text).toBe("quality 92/100 on 40 cases → 92/100 on 25 cases");
    expect(r.state).toBe("compared");
    if (r.state === "compared") {
      expect(r.delta).toBe(0);
      expect(r.from.cases).toBe(40);
      expect(r.to.cases).toBe(25);
    }
  });
  test("installed version not in the index", () => {
    expect(compareVersionQuality({ "2.0.0": entry(at, quality(9, 10)) }, "1.0.0", "2.0.0")).toEqual(
      {
        state: "not-compared",
        why: "installed-unscored",
        text: "quality not compared: 1.0.0 is not scored",
      },
    );
  });
  test("candidate unscored", () => {
    expect(cmp(quality(9, 10), undefined)).toEqual({
      state: "not-compared",
      why: "candidate-unscored",
      text: "quality not compared: 2.0.0 is not scored",
    });
  });
  test("both unscored", () => {
    expect(cmp(undefined, undefined)).toEqual({
      state: "not-compared",
      why: "both-unscored",
      text: "quality not compared: neither version is scored",
    });
  });
  test("malformed side", () => {
    expect(cmp({ bad: 1 }, quality(9, 10))).toEqual({
      state: "not-compared",
      why: "installed-malformed",
      text: "quality not compared: 1.0.0 has a malformed score",
    });
    expect(cmp(quality(9, 10), { bad: 1 })).toEqual({
      state: "not-compared",
      why: "candidate-malformed",
      text: "quality not compared: 2.0.0 has a malformed score",
    });
  });
  test("candidate gone", () => {
    expect(compareVersionQuality({ "1.0.0": entry(at, quality(9, 10)) }, "1.0.0", "2.0.0")).toEqual(
      {
        state: "not-compared",
        why: "candidate-gone",
        text: "quality not compared: 2.0.0 is no longer in the index",
      },
    );
    expect(compareVersionQuality({}, "1.0.0", "2.0.0").state).toBe("not-compared");
  });
  test("unreadable", () => {
    expect(qualityUnreadable()).toEqual({
      state: "not-compared",
      why: "registry-unreadable",
      text: "quality not compared: the registry could not be read or verified just now",
    });
  });
});

describe("evidenceApprovalFields", () => {
  const evidence = localInstallEvidence();
  test("one package states the four lines and no scope", () => {
    expect(evidenceApprovalFields(evidence, "com.example.a", 1)).toEqual({
      baseline: "not run (from a local folder)",
      tested: "not evaluated (from a local folder)",
      history: "none (from a local folder)",
      checked: "no checks published (from a local folder)",
    });
    expect(evidenceApprovalFields(evidence, "com.example.a", 0)).not.toHaveProperty(
      "evidenceScope",
    );
  });
  test("two packages say the other package, three say the 2 other packages", () => {
    expect(evidenceApprovalFields(evidence, "com.example.a", 2).evidenceScope).toBe(
      "for com.example.a only; the other package in this plan is not summarised here",
    );
    expect(evidenceApprovalFields(evidence, "com.example.a", 3).evidenceScope).toBe(
      "for com.example.a only; the 2 other packages in this plan are not summarised here",
    );
  });
  test("an id cannot forge a line of the prompt", () => {
    expect(evidenceApprovalFields(evidence, "a\nforged", 2).evidenceScope).not.toContain("\n");
  });
});
