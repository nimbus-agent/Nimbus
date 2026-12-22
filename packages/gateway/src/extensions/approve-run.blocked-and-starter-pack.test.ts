import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { signTrustStatement, trustStatementId } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import {
  installStarterPackFixture,
  PACK_FIXTURE,
  TOP_PACK_REFUSAL,
} from "../../test/helpers/starter-pack-fixture.ts";
import { listExtensions } from "../automation/extension-store.ts";
import { redactPayloadForConsentDisplay } from "../engine/executor.ts";
import { approveExtensionRun, approveMigratedExtensionRun } from "./approve-run.ts";
import { recordMigrationPrepared } from "./migration/migration-store.ts";
import { ExtensionRunGrantError } from "./run-grant-error.ts";
import { getRunGrant, listRunGrants } from "./run-grant-store.ts";
import { type Asked, gateThat, setupApproveRunTests } from "./testing/approve-run.test-helpers.ts";
import { recordTrustStatements, type StatementSource } from "./trust/trust-store.ts";
import { encodeBase64 } from "./verify-signature.ts";

const { cleanups, setup } = setupApproveRunTests();

describe("approving a blocked extension (I48)", () => {
  const NIMBUS_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 21);
  const NIMBUS_KEY = encodeBase64(nacl.sign.keyPair.fromSeed(NIMBUS_SEED).publicKey);
  const FEED: StatementSource = { kind: "feed", nimbusRootKey: NIMBUS_KEY };
  const ID = "com.example.blocked";

  async function takedown(db: Database, reason: string): Promise<string> {
    const s = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: NIMBUS_KEY,
        extensionId: ID,
        publisherId: "test-pub",
        versions: "*",
        reason,
      },
      NIMBUS_SEED,
    );
    expect(recordTrustStatements(db, [s], FEED, 1).inserted).toBe(1);
    return trustStatementId(s);
  }

  const runDeps = (s: Awaited<ReturnType<typeof setup>>, gate: (a: Asked) => Promise<boolean>) => ({
    db: s.db,
    env: s.env,
    gate,
    runtimeEnabled: true,
    now: () => 1,
  });

  test("the prompt shows each block, and the grant acknowledges exactly those ids", async () => {
    const s = await setup({ id: ID, signed: true });
    const id1 = await takedown(s.db, "malware");
    const seen: Asked[] = [];
    await approveExtensionRun(ID, runDeps(s, gateThat(true, seen)));
    const shown = seen[0]?.payload["trustBlocks"] as Array<Record<string, unknown>>;
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({
      statementId: id1,
      kind: "extension.takedown",
      issuer: "nimbus",
      reason: "malware",
    });
    // Nothing the owner must see is hidden by the consent display's redaction.
    expect(JSON.stringify(redactPayloadForConsentDisplay(seen[0]?.payload ?? {}))).toContain(
      "malware",
    );
    expect(getRunGrant(s.db, ID)?.trust_ack_json).toBe(JSON.stringify([id1]));
  });

  test("re-approving an otherwise identical grant after a NEW block prompts again", async () => {
    const s = await setup({ id: ID, signed: true });
    const seen: Asked[] = [];
    await approveExtensionRun(ID, runDeps(s, gateThat(true, seen)));
    expect(getRunGrant(s.db, ID)?.trust_ack_json).toBe("[]");
    const id1 = await takedown(s.db, "later report");
    const out = await approveExtensionRun(ID, runDeps(s, gateThat(true, seen)));
    expect(out.changed).toBe(true);
    expect(seen).toHaveLength(2);
    expect(getRunGrant(s.db, ID)?.trust_ack_json).toBe(JSON.stringify([id1]));
  });

  test("a block that lands while the prompt is open refuses RUN_CHANGED and grants nothing", async () => {
    const s = await setup({ id: ID, signed: true });
    await expect(
      approveExtensionRun(
        ID,
        runDeps(s, async () => {
          await takedown(s.db, "during the prompt");
          return true;
        }),
      ),
    ).rejects.toThrow("ERR_EXTENSION_RUN_CHANGED");
    expect(getRunGrant(s.db, ID)).toBeNull();
  });
});

describe("a starter pack is never approved to run", () => {
  async function packs() {
    const fx = await installStarterPackFixture("nimbus-approve-pack-");
    cleanups.push(fx.cleanup);
    return fx;
  }

  async function refusal(p: Promise<unknown>): Promise<ExtensionRunGrantError> {
    let caught: unknown;
    try {
      await p;
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ExtensionRunGrantError);
    return caught as ExtensionRunGrantError;
  }

  test("approveExtensionRun refuses ERR_EXTENSION_STARTER_PACK naming its transitive code members, before any prompt", async () => {
    const fx = await packs();
    const seen: Asked[] = [];
    const e = await refusal(
      approveExtensionRun(PACK_FIXTURE.topPack, {
        db: fx.db,
        env: fx.env,
        gate: gateThat(true, seen),
        runtimeEnabled: true,
        now: () => 1,
      }),
    );
    expect(e.code).toBe("ERR_EXTENSION_STARTER_PACK");
    expect(e.message).toBe(`ERR_EXTENSION_STARTER_PACK: ${TOP_PACK_REFUSAL}`);
    expect(seen).toHaveLength(0);
    expect(getRunGrant(fx.db, PACK_FIXTURE.topPack)).toBeNull();
    expect(listRunGrants(fx.db)).toHaveLength(0);
  });

  test("a pack with no members gets the short copy", async () => {
    const fx = await packs();
    const seen: Asked[] = [];
    const e = await refusal(
      approveExtensionRun(PACK_FIXTURE.barePack, {
        db: fx.db,
        env: fx.env,
        gate: gateThat(true, seen),
        runtimeEnabled: true,
        now: () => 1,
      }),
    );
    expect(e.message).toBe(
      `ERR_EXTENSION_STARTER_PACK: ${PACK_FIXTURE.barePack} is a starter pack: it has no code to run.`,
    );
    expect(seen).toHaveLength(0);
    expect(listRunGrants(fx.db)).toHaveLength(0);
  });

  test("a sub-pack lists only its own code member", async () => {
    const fx = await packs();
    const e = await refusal(
      approveExtensionRun(PACK_FIXTURE.subPack, {
        db: fx.db,
        env: fx.env,
        gate: async () => true,
        runtimeEnabled: true,
        now: () => 1,
      }),
    );
    expect(e.message).toBe(
      `ERR_EXTENSION_STARTER_PACK: ${PACK_FIXTURE.subPack} is a starter pack: it has no code to run. Approve its members instead: nimbus extension approve ${PACK_FIXTURE.codeB}`,
    );
  });

  test("the migration auto-approver (I46) refuses a pack too, and grants nothing", async () => {
    const fx = await packs();
    const digest =
      listExtensions(fx.db).find((r) => r.id === PACK_FIXTURE.topPack)?.tree_digest ?? null;
    expect(digest).not.toBeNull();
    recordMigrationPrepared(
      fx.db,
      {
        id: "mig-pack",
        legacyServiceId: "fixture_reader",
        extensionId: PACK_FIXTURE.topPack,
        version: "1.0.0",
        treeDigest: digest ?? "",
        stagePath: "/stage",
      },
      1,
    );
    const e = await refusal(
      approveMigratedExtensionRun(
        { db: fx.db, env: fx.env, runtimeEnabled: true, now: () => 1 },
        PACK_FIXTURE.topPack,
      ),
    );
    expect(e.code).toBe("ERR_EXTENSION_STARTER_PACK");
    expect(e.message).toBe(`ERR_EXTENSION_STARTER_PACK: ${TOP_PACK_REFUSAL}`);
    expect(listRunGrants(fx.db)).toHaveLength(0);
  });

  test("the pack's code members still approve one by one; installing the pack granted them nothing", async () => {
    const fx = await packs();
    expect(listRunGrants(fx.db)).toHaveLength(0);
    const seen: Asked[] = [];
    await approveExtensionRun(PACK_FIXTURE.codeA, {
      db: fx.db,
      env: fx.env,
      gate: gateThat(true, seen),
      runtimeEnabled: true,
      now: () => 1,
    });
    expect(seen).toHaveLength(1);
    expect(listRunGrants(fx.db).map((g) => g.extension_id)).toEqual([PACK_FIXTURE.codeA]);
  });
});
