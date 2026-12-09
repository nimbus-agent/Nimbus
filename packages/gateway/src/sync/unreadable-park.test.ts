import { describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { getConnectorHealth, transitionHealth } from "../connectors/health.ts";
import { createUnreadableLedger } from "../vault/unreadable-ledger.ts";
import { connectorUnreadableDetail } from "../vault/vault-recovery-messages.ts";
import { CredentialUnreadableError } from "./configured-probe.ts";
import type { CredentialUnreadableDetail } from "./types.ts";
import { UnauthenticatedError } from "./types.ts";
import { liftUnreadablePark, lostAuthNotification } from "./unreadable-park.ts";

function parked(id: string, m4: boolean) {
  const db = createMemoryIndexDb();
  transitionHealth(
    db,
    id,
    m4
      ? {
          type: "unauthenticated",
          credentialUnreadable: connectorUnreadableDetail("aws") as CredentialUnreadableDetail,
        }
      : { type: "unauthenticated" },
  );
  return db;
}

describe("liftUnreadablePark", () => {
  test("an M4 park whose keys the ledger no longer holds is moved back to healthy", () => {
    const db = parked("athena", true);
    const ledger = createUnreadableLedger();
    ledger.record("aws.access_key_id");
    ledger.markConnector("athena", ["aws.access_key_id"]);
    expect(liftUnreadablePark(db, getConnectorHealth(db, "athena"), "athena", ledger)).toBe(false);
    expect(getConnectorHealth(db, "athena").state).toBe("unauthenticated");
    // The owner stored a new AWS credential: the recovering vault clears the ledger entry.
    ledger.clear("aws.access_key_id");
    expect(liftUnreadablePark(db, getConnectorHealth(db, "athena"), "athena", ledger)).toBe(true);
    expect(getConnectorHealth(db, "athena").state).toBe("healthy");
  });

  test("after a restart (a fresh ledger that never marked it) the park is lifted", () => {
    const db = parked("aws", true);
    const lifted = liftUnreadablePark(
      db,
      getConnectorHealth(db, "aws"),
      "aws",
      createUnreadableLedger(),
    );
    expect(lifted).toBe(true);
  });

  test("an ordinary 401 park is never lifted", () => {
    const db = parked("github", false);
    const ledger = createUnreadableLedger();
    expect(liftUnreadablePark(db, getConnectorHealth(db, "github"), "github", ledger)).toBe(false);
    expect(getConnectorHealth(db, "github").state).toBe("unauthenticated");
  });

  test("a paused or rate-limited connector is never touched", () => {
    const db = createMemoryIndexDb();
    transitionHealth(db, "aws", { type: "paused" });
    expect(
      liftUnreadablePark(db, getConnectorHealth(db, "aws"), "aws", createUnreadableLedger()),
    ).toBe(false);
  });
});

describe("lostAuthNotification", () => {
  test("an unreadable credential names the credential owner's sign-in; a 401 the connector's", () => {
    expect(lostAuthNotification("athena", new CredentialUnreadableError("athena"))[1]).toBe(
      "athena connector lost authentication. Run: nimbus connector auth aws",
    );
    expect(
      lostAuthNotification(
        "snowflake",
        new CredentialUnreadableError("snowflake", ["teamvault.prod.snowflake.password"]),
      )[1],
    ).toBe(
      "snowflake connector lost authentication. Run: nimbus team vault put prod snowflake --secret snowflake.password=<value>",
    );
    expect(lostAuthNotification("athena", new UnauthenticatedError("401"))[1]).toBe(
      "athena connector lost authentication. Run: nimbus connector auth athena",
    );
  });
});
