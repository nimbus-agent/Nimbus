/**
 * The drift guard for `SECRET_IPC_METHODS` (IPC secrets S4; invariant I62): the list of methods
 * the gateway refuses on an unproven connection is DERIVED from the handler sources, so a new
 * method that reads a secret-shaped parameter or returns a `secretResult(...)` fails CI until it
 * is listed (or exempted below with a reason). See `secret-ipc-drift.ts` for the derivation.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { SECRET_IPC_METHODS } from "../../packages/gateway/src/ipc/proof/secret-ipc-methods.ts";
import { type Attribution, attributeSecretIpc, isSecretShaped } from "./secret-ipc-drift.ts";

/**
 * Methods whose handler reaches a secret-shaped name that is NOT a secret crossing the IPC.
 * Each entry is a reviewed fact about that method; a stale one (no longer flagged) fails below.
 */
const SECRET_SHAPED_BUT_NOT_SECRET: Readonly<Record<string, string>> = {
  "db.setMeta": "`value` is index metadata (a schema/meta row), not a credential",
  "exec.run": "`code` is the program text the owner asked to run, not a credential",
  "federation.namespace.publish": "`value` is a namespace filter value, not a credential",
  "connector.adoptLocalAuth":
    "runs the connector.auth handler in-process with a credential the gateway reads from a local CLI login; neither its params nor its result carry a secret",
};

/** Methods whose RESULT carries the secret (a params scan cannot see these). */
const RESULT_BORNE = ["vault.get", "clip.pair", "lan.openPairingWindow"];

const REPO = join(import.meta.dir, "..", "..");
const attributions = attributeSecretIpc(REPO, join(REPO, "packages", "gateway", "src", "ipc"));

function byMethod(): Map<string, { reads: Set<string>; returnsSecret: boolean; sites: string[] }> {
  const out = new Map<string, { reads: Set<string>; returnsSecret: boolean; sites: string[] }>();
  for (const a of attributions as Attribution[]) {
    const m = out.get(a.method) ?? { reads: new Set<string>(), returnsSecret: false, sites: [] };
    for (const r of a.secretReads) m.reads.add(r);
    m.returnsSecret ||= a.returnsSecret;
    m.sites.push(a.site);
    out.set(a.method, m);
  }
  return out;
}
const methods = byMethod();
const flagged = (m: { reads: Set<string>; returnsSecret: boolean }): boolean =>
  m.reads.size > 0 || m.returnsSecret;

describe("SECRET_IPC_METHODS is derived from the handlers (I62 drift guard)", () => {
  test("the scan resolves the dispatch surface (it cannot pass by finding nothing)", () => {
    expect(attributions.length).toBeGreaterThan(300);
    expect(methods.size).toBeGreaterThan(300);
  });

  test("every method that reads a secret-shaped param or returns secretResult(...) is listed or exempted", () => {
    const unlisted = [...methods]
      .filter(([name, m]) => flagged(m) && !SECRET_IPC_METHODS.has(name))
      .filter(([name]) => SECRET_SHAPED_BUT_NOT_SECRET[name] === undefined)
      .map(
        ([name, m]) =>
          `${name} (reads: ${[...m.reads].join(", ") || "-"}${m.returnsSecret ? "; returns secretResult" : ""}; at ${m.sites[0]})`,
      );
    expect(unlisted).toEqual([]);
  });

  test("every listed method is dispatched somewhere and carries a secret the scan can see", () => {
    for (const name of SECRET_IPC_METHODS) {
      const m = methods.get(name);
      expect(m, `${name} is not dispatched anywhere (a stale entry)`).toBeDefined();
      if (m !== undefined)
        expect(flagged(m), `${name}: no secret-shaped read or secretResult reached`).toBe(true);
    }
  });

  test("each result-borne secret method returns through secretResult(...)", () => {
    for (const name of RESULT_BORNE) {
      expect(SECRET_IPC_METHODS.has(name), name).toBe(true);
      expect(methods.get(name)?.returnsSecret, `${name} lost its secretResult marker`).toBe(true);
    }
  });

  test("no exemption is stale or contradicts the list", () => {
    for (const [name, reason] of Object.entries(SECRET_SHAPED_BUT_NOT_SECRET)) {
      expect(reason.length).toBeGreaterThan(20);
      expect(SECRET_IPC_METHODS.has(name), `${name} is both listed and exempted`).toBe(false);
      const m = methods.get(name);
      expect(m !== undefined && flagged(m), `${name} is exempted but no longer flagged`).toBe(true);
    }
  });
});

describe("isSecretShaped", () => {
  test("exact names and secret suffixes on identifier-like names", () => {
    for (const n of [
      "token",
      "password",
      "passphrase",
      "secrets",
      "value",
      "code",
      "recoverySeed",
    ]) {
      expect(isSecretShaped(n), n).toBe(true);
    }
    for (const n of [
      "personalAccessToken",
      "datadogApiKey",
      "azureClientSecret",
      "snowflakePrivateKey",
      "awsSecretAccessKey",
    ]) {
      expect(isSecretShaped(n), n).toBe(true);
    }
  });

  test("ordinary names and dotted Vault key names are not secret-shaped", () => {
    for (const n of [
      "key",
      "label",
      "serviceId",
      "scopes",
      "github.token",
      "readwise.token",
      "tokenCount",
    ]) {
      expect(isSecretShaped(n), n).toBe(false);
    }
  });
});
