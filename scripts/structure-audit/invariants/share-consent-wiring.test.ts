// D21 (I27): the share consent wiring must bind the approval to the origin-aware owner broker and the
// answer to respondIf, and the boot sites must use that wiring with the shareConsent singleton.
import { describe, expect, test } from "bun:test";
import { checkShareConsentBrokerConfinement } from "./share-sync-index-incident.ts";

describe("D21 — the share consent wiring", () => {
  const WIRING = "packages/gateway/src/platform/assemble/share-consent-wiring.ts";
  const GOOD = `broker.setTargetedSend(s); requestApproval: (...a) => broker.requestFrom(i, t, o),
    respondApproval: (id, ok, may) => broker.respondIf(id, ok, may), x: () => broker.denyFrom(c)`;

  test("the wiring as it should be passes", () => {
    expect(checkShareConsentBrokerConfinement([{ relPath: WIRING, contents: GOOD }])).toEqual([]);
  });

  test("requires the wiring to answer through respondIf, the origin-aware request and denyFrom", () => {
    for (const bad of [
      GOOD.replace("broker.respondIf(", "broker.respond("),
      GOOD.replace("broker.requestFrom(", "broker.request("),
      GOOD.replace("broker.denyFrom(", "void ("),
      `requestApproval: () => true`,
    ]) {
      const v = checkShareConsentBrokerConfinement([{ relPath: WIRING, contents: bad }]);
      expect(v.map((x) => x.rule)).toEqual(["D21-share-consent-broker"]);
    }
  });

  test("requires assemble.ts and federation-boot.ts to use the wiring with shareConsent", () => {
    const bad = checkShareConsentBrokerConfinement([
      { relPath: "packages/gateway/src/platform/assemble.ts", contents: `shareApprovalDeps(x, t)` },
      {
        relPath: "packages/gateway/src/platform/assemble/federation-boot.ts",
        contents: `requestApproval: async () => true,`,
      },
    ]);
    expect(bad.map((x) => x.file)).toEqual([
      "packages/gateway/src/platform/assemble.ts",
      "packages/gateway/src/platform/assemble/federation-boot.ts",
    ]);
    const good = checkShareConsentBrokerConfinement([
      {
        relPath: "packages/gateway/src/platform/assemble.ts",
        contents: `shareApprovalDeps(shareConsent, T); bindShareConsentSend(shareConsent, ipc);`,
      },
      {
        relPath: "packages/gateway/src/platform/assemble/federation-boot.ts",
        contents: `requestApproval: forwardShareApproval(shareConsent, T),`,
      },
    ]);
    expect(good).toHaveLength(0);
  });
});

describe("D21 — the share broker never broadcasts (review 2026-12-22)", () => {
  test("shareConsent.setBroadcast, .request and .requestVerdict are refused outside tests", () => {
    for (const code of [
      "shareConsent.setBroadcast((m, p) => ipc.broadcast(m, p));",
      "await shareConsent.request(input, ttl);",
      "await shareConsent.requestVerdict(input, ttl);",
    ]) {
      const v = checkShareConsentBrokerConfinement([
        { relPath: "packages/gateway/src/platform/somewhere.ts", contents: code },
      ]);
      expect(
        v.map((x) => x.rule),
        code,
      ).toEqual(["D21-share-consent-broadcast"]);
    }
    const ok = checkShareConsentBrokerConfinement([
      { relPath: "packages/gateway/src/x.ts", contents: "shareConsent.requestFrom(i, t, o);" },
      { relPath: "packages/gateway/src/x.test.ts", contents: "shareConsent.request(i, t);" },
    ]);
    expect(ok).toEqual([]);
  });
});
