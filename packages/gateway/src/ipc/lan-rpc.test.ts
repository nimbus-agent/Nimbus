import { describe, expect, test } from "bun:test";
import { checkLanMethodAllowed, LanError } from "./lan-rpc.ts";

describe("checkLanMethodAllowed", () => {
  test("allows read methods without grant-write", () => {
    expect(() =>
      checkLanMethodAllowed("index.search", { peerId: "p", writeAllowed: false }),
    ).not.toThrow();
  });

  test("rejects forbidden namespaces regardless of grant-write", () => {
    for (const method of [
      "vault.list",
      "updater.checkNow",
      "lan.grantWrite",
      "profile.create",
      "chatops.status",
      "chatops.start",
      "tribal.status",
      "tribal.list",
      "tribal.capture",
    ]) {
      expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed: true })).toThrow(
        LanError,
      );
    }
  });

  test("rejects write method without grant — rpcCode -32603", () => {
    try {
      checkLanMethodAllowed("engine.ask", { peerId: "p", writeAllowed: false });
      throw new Error("expected");
    } catch (err) {
      expect(err).toBeInstanceOf(LanError);
      expect((err as LanError).rpcCode).toBe(-32603);
      expect((err as LanError).message).toMatch(/ERR_LAN_WRITE_FORBIDDEN/);
    }
  });

  test("allows write method with grant", () => {
    expect(() =>
      checkLanMethodAllowed("engine.ask", { peerId: "p", writeAllowed: true }),
    ).not.toThrow();
  });

  test("rejects audit namespace regardless of grant-write", () => {
    expect(() =>
      checkLanMethodAllowed("audit.export", { peerId: "p", writeAllowed: true }),
    ).toThrow(LanError);
    expect(() => checkLanMethodAllowed("audit.list", { peerId: "p", writeAllowed: true })).toThrow(
      LanError,
    );
  });

  test("rejects the AD4 proof methods: the whole audit namespace is off the LAN", () => {
    for (const m of ["audit.proveByProposer", "audit.listByDoor", "audit.replay"]) {
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: true })).toThrow(LanError);
    }
  });

  test("rejects data namespace regardless of grant-write", () => {
    expect(() => checkLanMethodAllowed("data.delete", { peerId: "p", writeAllowed: true })).toThrow(
      LanError,
    );
    expect(() => checkLanMethodAllowed("data.export", { peerId: "p", writeAllowed: true })).toThrow(
      LanError,
    );
  });

  test("rejects connector.addMcp regardless of grant-write", () => {
    expect(() =>
      checkLanMethodAllowed("connector.addMcp", { peerId: "p", writeAllowed: true }),
    ).toThrow(LanError);
  });

  test("rejects the media namespace regardless of grant-write (I5, S2 multimodal I/O)", () => {
    expect(() =>
      checkLanMethodAllowed("media.understand", { peerId: "p", writeAllowed: true }),
    ).toThrow(LanError);
    expect(() =>
      checkLanMethodAllowed("media.understand", { peerId: "p", writeAllowed: false }),
    ).toThrow(LanError);
  });

  /**
   * PR 4's three consent-management methods. Consent to send a user's photos to a third party is
   * the local owner's to give, and a LAN peer must never be able to grant it — nor to ENUMERATE
   * which artifacts the owner has already exposed, which is why `media.grants.list` is forbidden
   * too even though it writes nothing: it is a read, but a read of exactly the fact I27/I30-style
   * reasoning treats as sensitive. All three ride the pre-existing `media` NAMESPACE forbid rather
   * than needing a new entry — this test is the proof that they actually do, not an assumption.
   */
  test.each(["media.allowRemote", "media.grants.list", "media.grants.revoke"])(
    "%s is LAN-forbidden regardless of grant-write",
    (method) => {
      expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed: true })).toThrow(
        LanError,
      );
      expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed: false })).toThrow(
        LanError,
      );
    },
  );

  /**
   * The whole `fleet` namespace, for two independent reasons: `fleet.runNow` spends the owner's
   * CPU (and, under `[fleet] allow_remote`, their frontier budget) on unattended work, and
   * `fleet.briefs`/`fleet.show` hand back last night's synthesised answers over the private index.
   * Asserted on the MESSAGE, not just the class, because the namespace forbid and the write gate
   * throw the same `LanError` — a `toThrow(LanError)` alone would pass if `fleet` were merely
   * write-gated, which is exactly what this must not be.
   *
   * These methods are served from Task 9 onward; the forbid is deliberately in place first, since
   * `checkLanMethodAllowed` is a pure string check and a namespace that arrives already closed
   * cannot be opened by an oversight in the commit that adds the handlers.
   */
  test.each(["fleet.runNow", "fleet.briefs", "fleet.show", "fleet.status", "fleet.digest"])(
    "%s is not callable over LAN regardless of grant-write",
    (method) => {
      for (const writeAllowed of [true, false]) {
        expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
          /not callable over LAN/,
        );
      }
    },
  );

  // IaC drift D2 (OR-DRIFT-1): the owner's CLI only; a peer can neither start a plan nor read findings.
  test.each(["iac.driftCheck", "iac.driftLatest", "iac.anything"])(
    "%s is not callable over LAN regardless of grant-write",
    (method) => {
      for (const writeAllowed of [true, false]) {
        expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
          /not callable over LAN/,
        );
      }
    },
  );

  test.each([
    "briefing.latest",
    "briefing.list",
    "briefing.get",
    "briefing.status",
    "briefing.runNow",
  ])("%s is not callable over LAN regardless of grant-write", (method) => {
    for (const writeAllowed of [true, false]) {
      expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
        /not callable over LAN/,
      );
    }
  });

  test.each([
    "incident.list",
    "incident.get",
    "incident.assemble",
    "incident.timeline",
    "incident.postmortem",
    "incident.postmortemPush",
    "incident.proposals",
    "incident.remediate",
    "incident.dryRun",
    "incident.undo",
    "incident.advisory",
    "incident.advisorySet",
    "incident.causeSet",
    "incident.causes",
  ])("%s is not callable over LAN regardless of grant-write (Phase 10 IC3)", (method) => {
    for (const writeAllowed of [true, false]) {
      expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
        /not callable over LAN/,
      );
    }
  });

  test("negative controls: agents.incident and federation.query are NOT refused by the `incident` entry", () => {
    for (const writeAllowed of [true, false]) {
      for (const method of ["agents.incident", "federation.query"]) {
        expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).not.toThrow();
      }
    }
  });

  test("negative control: agents.briefing is NOT refused by the `briefing` namespace entry", () => {
    for (const writeAllowed of [true, false]) {
      expect(() =>
        checkLanMethodAllowed("agents.briefing", { peerId: "p", writeAllowed }),
      ).not.toThrow();
    }
  });

  test.each(["cost.anomalies", "cost.waste", "cost.anything"])(
    "%s is not callable over LAN regardless of grant-write",
    (method) => {
      for (const writeAllowed of [true, false]) {
        expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
          /not callable over LAN/,
        );
      }
    },
  );

  test.each(["oncall.pushedList", "oncall.pushedGet", "oncall.pushedRetry", "oncall.now"])(
    "%s is not callable over LAN regardless of grant-write",
    (method) => {
      for (const writeAllowed of [true, false]) {
        expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
          /not callable over LAN/,
        );
      }
    },
  );

  test.each([
    "capture.status",
    "capture.submit",
    "captures.list",
    "captures.get",
    "captures.revoke",
    "capture.mine",
    "capture.describe",
    "approvals.list",
    "approvals.get",
    "approvals.approve",
    "approvals.decline",
  ])("%s is not callable over LAN regardless of grant-write", (method) => {
    for (const writeAllowed of [true, false]) {
      expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
        /not callable over LAN/,
      );
    }
  });

  test("statuspage.model is not callable over LAN regardless of grant-write (Phase 17)", () => {
    for (const writeAllowed of [true, false]) {
      expect(() =>
        checkLanMethodAllowed("statuspage.model", { peerId: "p", writeAllowed }),
      ).toThrow(/not callable over LAN/);
    }
  });

  test("negative control: the match is the exact namespace, not a prefix", () => {
    expect(() =>
      checkLanMethodAllowed("oncallish.read", { peerId: "p", writeAllowed: false }),
    ).not.toThrow();
  });

  test("negative control: agents.oncall is NOT refused by the `oncall` namespace entry", () => {
    // The check splits on the FIRST segment, so `agents.oncall` keys on `agents` (not forbidden,
    // not a write method) — forbidding the `oncall` namespace must not take the agent with it.
    for (const writeAllowed of [true, false]) {
      expect(() =>
        checkLanMethodAllowed("agents.oncall", { peerId: "p", writeAllowed }),
      ).not.toThrow();
    }
  });

  /**
   * The whole `toolgen` namespace (S2 runtime tool generation), matching exec/computer/media/
   * fleet above. `toolgen.create` is RCE-class by definition -- it registers model-authored code
   * that then runs -- and `toolgen.approvalRespond` is the LOCAL owner answering a registration
   * prompt; admitting either over the wire would let a paired peer approve LLM-authored code
   * running on the owner's machine with the owner's credentials, defeating the entire I39 gate.
   * Asserted on the MESSAGE, not just the class, for the same reason as fleet above: the namespace
   * forbid and the write gate throw the same `LanError`.
   */
  test.each(["toolgen.create", "toolgen.approvalRespond", "toolgen.list", "toolgen.revoke"])(
    "%s is not callable over LAN regardless of grant-write",
    (method) => {
      for (const writeAllowed of [true, false]) {
        expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
          /not callable over LAN/,
        );
      }
    },
  );

  test.each(["migration.list", "migration.accept", "migration.decline", "migration.retry"])(
    "%s is not callable over LAN regardless of grant-write",
    (method) => {
      for (const writeAllowed of [true, false]) {
        expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
          /not callable over LAN/,
        );
      }
    },
  );

  test.each([
    "trust.status",
    "trust.refresh",
    "registry.add",
    "registry.list",
    "registry.refresh",
    "registry.remove",
    "pack.list",
    "pack.install",
  ])("%s is not callable over LAN regardless of grant-write", (method) => {
    for (const writeAllowed of [true, false]) {
      expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
        /not callable over LAN/,
      );
    }
  });

  test("rejects connector.addMcp even with writeAllowed false (also forbidden, not just write-gated)", () => {
    expect(() =>
      checkLanMethodAllowed("connector.addMcp", { peerId: "p", writeAllowed: false }),
    ).toThrow(LanError);
    let thrown: LanError | undefined;
    try {
      checkLanMethodAllowed("connector.addMcp", { peerId: "p", writeAllowed: false });
    } catch (e) {
      thrown = e as LanError;
    }
    expect(thrown?.message).toMatch(/ERR_METHOD_NOT_ALLOWED/);
  });
});

describe("security namespace over LAN", () => {
  test("rejected by checkLanMethodAllowed regardless of grant-write (I5)", () => {
    expect(() =>
      checkLanMethodAllowed("security.scan", { peerId: "p", writeAllowed: true }),
    ).toThrow(LanError);
    expect(() =>
      checkLanMethodAllowed("security.scan", { peerId: "p", writeAllowed: false }),
    ).toThrow(LanError);
  });
});

describe("extension management over LAN (I5 — CLI-only)", () => {
  test("install/enable/disable/remove are forbidden over LAN regardless of grant-write", () => {
    for (const m of [
      "extension.install",
      "extension.enable",
      "extension.disable",
      "extension.remove",
    ]) {
      // forbidden even with writeAllowed: true (fully forbidden, not merely write-gated)
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: true })).toThrow(LanError);
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: false })).toThrow(
        LanError,
      );
    }
  });

  test("credentialSet/credentialStatus are forbidden over LAN regardless of grant-write", () => {
    for (const m of [
      "extension.credentialSet",
      "extension.credentialStatus",
      "extension.eval",
      "extension.audit",
      "extension.verifyProvenance",
    ]) {
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: true })).toThrow(LanError);
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: false })).toThrow(
        LanError,
      );
    }
  });

  test("extension.install rejection is ERR_METHOD_NOT_ALLOWED (not merely write-forbidden)", () => {
    let thrown: LanError | undefined;
    try {
      checkLanMethodAllowed("extension.install", { peerId: "p", writeAllowed: true });
    } catch (e) {
      thrown = e as LanError;
    }
    expect(thrown).toBeInstanceOf(LanError);
    expect(thrown?.message).toMatch(/ERR_METHOD_NOT_ALLOWED/);
  });
});
