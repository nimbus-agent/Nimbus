import { describe, expect, test } from "bun:test";
import { checkLanMethodAllowed, LanError } from "./lan-rpc.ts";

describe("share over LAN (I5 — Slice 8)", () => {
  test("share.create + share.prune + share.approvalRespond are fully forbidden over LAN regardless of grant-write", () => {
    for (const m of ["share.create", "share.prune", "share.approvalRespond"]) {
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: true })).toThrow(LanError);
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: false })).toThrow(
        LanError,
      );
    }
  });

  test("share.create rejection is ERR_METHOD_NOT_ALLOWED (fully forbidden, not merely write-gated)", () => {
    let thrown: LanError | undefined;
    try {
      checkLanMethodAllowed("share.create", { peerId: "p", writeAllowed: true });
    } catch (e) {
      thrown = e as LanError;
    }
    expect(thrown).toBeInstanceOf(LanError);
    expect(thrown?.rpcCode).toBe(-32601);
    expect(thrown?.message).toMatch(/ERR_METHOD_NOT_ALLOWED/);
  });

  test("the four share reads are admitted over LAN (default-allow)", () => {
    const peer = { peerId: "p", writeAllowed: false };
    for (const m of ["share.verify", "share.list", "share.get", "share.pubkey"]) {
      expect(() => checkLanMethodAllowed(m, peer)).not.toThrow();
    }
  });
});

describe("federation over LAN (I5 + I17)", () => {
  const peer = { peerId: "p", writeAllowed: false };

  test("federation.query and federation.expertise are admitted over LAN", () => {
    expect(() => checkLanMethodAllowed("federation.query", peer)).not.toThrow();
    expect(() => checkLanMethodAllowed("federation.expertise", peer)).not.toThrow();
  });

  test("federation.policy is admitted over LAN (read-only signed bundle)", () => {
    expect(() => checkLanMethodAllowed("federation.policy", peer)).not.toThrow();
  });

  test("federation.auditExport is admitted over LAN (consent-gated, metadata-only slice)", () => {
    expect(() => checkLanMethodAllowed("federation.auditExport", peer)).not.toThrow();
  });

  test("federation management methods are forbidden over LAN", () => {
    for (const m of [
      "federation.discover",
      "federation.pair",
      "federation.peers",
      "federation.namespace.publish",
      "federation.namespace.grant",
      "federation.namespace.revoke",
    ]) {
      expect(() => checkLanMethodAllowed(m, peer)).toThrow(LanError);
    }
  });

  test("local-only owner/asker methods are forbidden over LAN (consentRespond/ask/askExpertise)", () => {
    for (const m of ["federation.consentRespond", "federation.ask", "federation.askExpertise"]) {
      expect(() => checkLanMethodAllowed(m, peer)).toThrow(LanError);
    }
  });

  test("vault/data/extension remain forbidden over LAN", () => {
    for (const m of ["vault.get", "data.export", "extension.install"]) {
      expect(() => checkLanMethodAllowed(m, peer)).toThrow(LanError);
    }
  });

  test("federation.shareForward is forbidden over LAN; federation.shareReceive is answerable", () => {
    // shareForward is the local-only asker entrypoint (like federation.ask) — forbidden over LAN.
    expect(() => checkLanMethodAllowed("federation.shareForward", peer)).toThrow(LanError);
    expect(() => checkLanMethodAllowed("federation.shareForward", peer)).toThrow(
      /not callable over LAN/,
    );
    // shareReceive is the answering method (how shares arrive over the wire) — must stay admitted.
    expect(() => checkLanMethodAllowed("federation.shareReceive", peer)).not.toThrow();
  });
});

describe("glossary over LAN (I5 — on-demand passes are write-class and local-only)", () => {
  test("forbids the glossary namespace over LAN", () => {
    const peer = { peerId: "p1", writeAllowed: true };
    expect(() => checkLanMethodAllowed("glossary.refresh", peer)).toThrow("not callable over LAN");
    expect(() => checkLanMethodAllowed("glossary.rebuild", peer)).toThrow("not callable over LAN");
    // The read-only agent stays reachable, like the other nine agents.
    expect(() => checkLanMethodAllowed("agents.glossary", peer)).not.toThrow();
  });
});

describe("decisions over LAN (I5 — on-demand passes are write-class and local-only)", () => {
  test("forbids the decisions namespace over LAN", () => {
    const peer = { peerId: "p1", writeAllowed: true };
    expect(() => checkLanMethodAllowed("decisions.refresh", peer)).toThrow("not callable over LAN");
    expect(() => checkLanMethodAllowed("decisions.rebuild", peer)).toThrow("not callable over LAN");
    expect(() => checkLanMethodAllowed("decisions.status", peer)).toThrow("not callable over LAN");
    // The read-only agent stays reachable, like the other nine agents.
    expect(() => checkLanMethodAllowed("agents.decisions", peer)).not.toThrow();
  });
});

describe("ownership over LAN (I5 — on-demand passes are write-class and local-only)", () => {
  test("forbids the ownership namespace over LAN", () => {
    const peer = { peerId: "p1", writeAllowed: true };
    expect(() => checkLanMethodAllowed("agents.ownership", peer)).not.toThrow();
    expect(() => checkLanMethodAllowed("ownership.refresh", peer)).toThrow(/not callable over LAN/);
  });
});

describe("premortem over LAN (I5 — writes local rows and spends the local model budget)", () => {
  test("premortem.refresh is forbidden over LAN", () => {
    // It writes local rows and can spend the local model budget. Only the
    // read-only agents.premortem brief (PR B, a separate namespace) is LAN-reachable.
    const peer = { peerId: "p1", writeAllowed: true };
    expect(() => checkLanMethodAllowed("premortem.refresh", peer)).toThrow(/not callable over LAN/);
  });
});

describe("index.rebody over LAN (I5 — drives outbound third-party API traffic)", () => {
  test("index.rebody and index.rebodyCancel are forbidden over LAN regardless of grant-write", () => {
    for (const m of ["index.rebody", "index.rebodyCancel"]) {
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: true })).toThrow(LanError);
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: false })).toThrow(
        LanError,
      );
    }
  });

  test("index.rebody rejection is ERR_METHOD_NOT_ALLOWED (fully forbidden, not merely write-gated)", () => {
    let thrown: LanError | undefined;
    try {
      checkLanMethodAllowed("index.rebody", { peerId: "p", writeAllowed: true });
    } catch (e) {
      thrown = e as LanError;
    }
    expect(thrown).toBeInstanceOf(LanError);
    expect(thrown?.rpcCode).toBe(-32601);
    expect(thrown?.message).toMatch(/ERR_METHOD_NOT_ALLOWED/);
  });
});

describe("index.regraph over LAN (I5 — rewrites the owner's relationship graph)", () => {
  test("index.regraph is forbidden over LAN regardless of grant-write", () => {
    for (const writeAllowed of [true, false]) {
      let thrown: LanError | undefined;
      try {
        checkLanMethodAllowed("index.regraph", { peerId: "p", writeAllowed });
      } catch (e) {
        thrown = e as LanError;
      }
      expect(thrown).toBeInstanceOf(LanError);
      expect(thrown?.rpcCode).toBe(-32601);
      expect(thrown?.message).toMatch(/ERR_METHOD_NOT_ALLOWED/);
    }
  });

  test("a read in the same namespace stays callable (the entry is the method, not index.*)", () => {
    expect(() =>
      checkLanMethodAllowed("index.searchRanked", { peerId: "p", writeAllowed: false }),
    ).not.toThrow();
  });
});

describe("clip over LAN (I5 / I30 — pairing must stay owner-opened)", () => {
  test("forbids the clip namespace over LAN regardless of grant-write", () => {
    for (const peer of [
      { peerId: "p1", writeAllowed: true },
      { peerId: "p1", writeAllowed: false },
    ]) {
      // clip.pair opens the I30 pairing window and returns the one-time code; admitting it over
      // LAN would let a paired peer mint its own clip token without the owner ever running
      // `nimbus clip pair`. Proven on a second method too, to show the namespace entry is doing
      // the work rather than a coincidental single-method match.
      expect(() => checkLanMethodAllowed("clip.pair", peer)).toThrow(LanError);
      expect(() => checkLanMethodAllowed("clip.status", peer)).toThrow(LanError);
    }
  });

  test("clip.pair rejection is ERR_METHOD_NOT_ALLOWED (fully forbidden, not merely write-gated)", () => {
    let thrown: LanError | undefined;
    try {
      checkLanMethodAllowed("clip.pair", { peerId: "p", writeAllowed: true });
    } catch (e) {
      thrown = e as LanError;
    }
    expect(thrown).toBeInstanceOf(LanError);
    expect(thrown?.rpcCode).toBe(-32601);
    expect(thrown?.message).toMatch(/ERR_METHOD_NOT_ALLOWED/);
  });
});

describe("demo over LAN (I41 clause 5 — the demo seeder is local CLI only)", () => {
  test.each(["demo.seed", "demo.firePage"])(
    "forbids %s over LAN regardless of grant-write",
    (method) => {
      for (const peer of [
        { peerId: "p1", writeAllowed: true },
        { peerId: "p1", writeAllowed: false },
      ]) {
        let thrown: LanError | undefined;
        try {
          checkLanMethodAllowed(method, peer);
        } catch (e) {
          thrown = e as LanError;
        }
        expect(thrown).toBeInstanceOf(LanError);
        expect(thrown?.rpcCode).toBe(-32601);
        expect(thrown?.message).toMatch(/ERR_METHOD_NOT_ALLOWED/);
      }
    },
  );

  // Negative control: the namespace entry is doing the work, not a coincidental broader match.
  test("agents.ownership is still allowed", () => {
    expect(() =>
      checkLanMethodAllowed("agents.ownership", { peerId: "p1", writeAllowed: false }),
    ).not.toThrow();
  });
});

test("catalog.list is LAN-forbidden", () => {
  const peer = { peerId: "p", writeAllowed: true };
  expect(() => checkLanMethodAllowed("catalog.list", peer)).toThrow(/not callable over LAN/);
  expect(() => checkLanMethodAllowed("agents.ownership", peer)).not.toThrow(); // negative control
});

describe("tour and locality over LAN (nimbus wow)", () => {
  test("tour.* and locality.* are refused over LAN; agents.ownership is still admitted", () => {
    const peer = { peerId: "p", writeAllowed: true };
    expect(() => checkLanMethodAllowed("tour.plan", peer)).toThrow(/not callable over LAN/);
    expect(() => checkLanMethodAllowed("locality.report", peer)).toThrow(/not callable over LAN/);
    expect(() => checkLanMethodAllowed("agents.ownership", peer)).not.toThrow(); // negative control
  });
});

test("both local-auth methods are refused over LAN; a sibling connector read is not", () => {
  const peer = { peerId: "p", writeAllowed: true };
  for (const m of ["connector.detectLocalAuth", "connector.adoptLocalAuth"]) {
    expect(() => checkLanMethodAllowed(m, peer)).toThrow(LanError);
  }
  // Negative control: the denylist is not simply refusing every connector.* method.
  expect(() => checkLanMethodAllowed("connector.listStatus", peer)).not.toThrow();
});

describe("user-MCP list/call over LAN (I42 — CLI-only)", () => {
  test.each(["connector.userMcpTools", "connector.userMcpCall"])(
    "%s is refused regardless of grant-write",
    (method) => {
      for (const writeAllowed of [true, false]) {
        expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
          /ERR_METHOD_NOT_ALLOWED/,
        );
      }
    },
  );

  test("negative control: connector.listStatus is still LAN-callable", () => {
    expect(() =>
      checkLanMethodAllowed("connector.listStatus", { peerId: "p", writeAllowed: false }),
    ).not.toThrow();
  });

  test("config.explain is LAN-forbidden regardless of grant-write", () => {
    for (const writeAllowed of [true, false]) {
      expect(() => checkLanMethodAllowed("config.explain", { peerId: "p", writeAllowed })).toThrow(
        LanError,
      );
    }
  });

  test("config.validate is still LAN-callable", () => {
    expect(() =>
      checkLanMethodAllowed("config.validate", { peerId: "p", writeAllowed: false }),
    ).not.toThrow();
  });
});

describe("connector write opt-in methods", () => {
  test("all three are refused over the LAN, even for a peer granted write", () => {
    for (const method of [
      "connector.writesEnable",
      "connector.writesDisable",
      "connector.writesStatus",
    ]) {
      expect(
        () => checkLanMethodAllowed(method, { peerId: "p", writeAllowed: true }),
        method,
      ).toThrow(LanError);
    }
  });
});
