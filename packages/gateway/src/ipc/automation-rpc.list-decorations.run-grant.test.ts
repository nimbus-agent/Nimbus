import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { listExtensions } from "../automation/extension-store.ts";
import {
  recordTrustStatements,
  replaceCurrentVerifications,
} from "../extensions/trust/trust-store.ts";
import { encodeBase64 } from "../extensions/verify-signature.ts";
import { dispatchAutomationRpc } from "./automation-rpc.ts";
import {
  type ListItem,
  listed,
  setupAutomationRpcRunGrantTests,
} from "./testing/automation-rpc.run-grant.test-helpers.ts";

const { installed } = setupAutomationRpcRunGrantTests();

describe("extension.list / extension.info show a blocked extension (I48)", () => {
  test("a Nimbus takedown makes it blocked, with the block listed", async () => {
    const { db } = await installed();
    // Give the installed copy a publisher (display only: list/info read the hash-checked manifest).
    const installPath = listExtensions(db)[0]?.install_path ?? "";
    const manifestPath = join(installPath, "nimbus.extension.json");
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    m["publisher"] = { id: "acme", key: encodeBase64(new Uint8Array(32).fill(7)) };
    m["signature"] = `${"A".repeat(86)}==`;
    writeFileSync(manifestPath, JSON.stringify(m));
    db.run("UPDATE extension SET manifest_hash = ? WHERE id = 'rpc.run'", [
      createHash("sha256").update(readFileSync(manifestPath)).digest("hex"),
    ]);
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 5);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const s = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: nimbusKey,
        extensionId: "rpc.run",
        publisherId: "acme",
        versions: "*",
        reason: "malware",
      },
      seed,
    );
    recordTrustStatements(db, [s], { kind: "feed", nimbusRootKey: nimbusKey }, 1);

    const item = (await listed(db))[0] as ListItem & { blockedBy: Array<{ reason: string }> };
    expect(item.runState).toBe("blocked");
    expect(item.blockedBy.map((b) => b.reason)).toEqual(["malware"]);
    const info = (await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "rpc.run" },
      db,
    })) as { value: { extension: { runState: string; blockedBy: unknown[] } } };
    expect(info.value.extension.runState).toBe("blocked");
    expect(info.value.extension.blockedBy).toHaveLength(1);
  });
});

describe("extension.list / extension.info report the verified publisher (R6)", () => {
  test("listed when the current Nimbus verification names the verifying key; none otherwise", async () => {
    const { db } = await installed();
    const installPath = listExtensions(db)[0]?.install_path ?? "";
    const manifestPath = join(installPath, "nimbus.extension.json");
    const m = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const publisherKey = encodeBase64(new Uint8Array(32).fill(7));
    m["publisher"] = { id: "acme", key: publisherKey };
    m["signature"] = `${"A".repeat(86)}==`;
    writeFileSync(manifestPath, JSON.stringify(m));
    db.run("UPDATE extension SET manifest_hash = ? WHERE id = 'rpc.run'", [
      createHash("sha256").update(readFileSync(manifestPath)).digest("hex"),
    ]);
    // A registry-installed copy (R6 as amended 2026-10-27: a local-path copy never carries the badge).
    db.run(
      "UPDATE extension SET source_registry = 'main', source_root_fingerprint = ? WHERE id = 'rpc.run'",
      ["c".repeat(32)],
    );
    expect((await listed(db))[0]?.verifiedPublisher).toBeNull();
    // The verified manifest's publisher reaches the CLI (it renders the id, the key and the badge).
    expect((await listed(db))[0]?.publisher).toEqual({ id: "acme", key: publisherKey });
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 15);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const vouch = await signTrustStatement(
      {
        kind: "publisher.verified",
        issuedAt: "2026-10-27T12:00:00Z",
        signerKey: nimbusKey,
        publisherId: "acme",
        keys: [publisherKey],
        github: "acme-dev",
        verifiedAt: "2026-10-20T00:00:00Z",
      },
      seed,
    );
    replaceCurrentVerifications(db, [vouch], nimbusKey, 1);
    const badge = { github: "acme-dev", verifiedAt: "2026-10-20T00:00:00Z" };
    expect((await listed(db))[0]?.verifiedPublisher).toEqual(badge);
    const info = (await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "rpc.run" },
      db,
    })) as { value: { extension: { verifiedPublisher: unknown } } };
    expect(info.value.extension.verifiedPublisher).toEqual(badge);
    expect((info.value.extension as { publisher?: unknown }).publisher).toEqual({
      id: "acme",
      key: publisherKey,
    });
    // The same copy recorded as a local-path install shows no badge.
    db.run(
      "UPDATE extension SET source_registry = NULL, source_root_fingerprint = NULL WHERE id = 'rpc.run'",
    );
    expect((await listed(db))[0]?.verifiedPublisher).toBeNull();
    db.run(
      "UPDATE extension SET source_registry = 'main', source_root_fingerprint = ? WHERE id = 'rpc.run'",
      ["c".repeat(32)],
    );
    // A copy that no longer matches its installed hashes (a tampered entry file, which a boot pass
    // disables for the hash without ever marking the signature registry) never carries the badge.
    const entry = join(installPath, "dist", "index.js");
    writeFileSync(
      entry,
      `${readFileSync(entry, "utf8")}
// tampered
`,
    );
    expect((await listed(db))[0]?.verifiedPublisher).toBeNull();
  });
});
