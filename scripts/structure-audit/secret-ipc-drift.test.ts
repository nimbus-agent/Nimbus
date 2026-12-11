/**
 * The drift guard for `SECRET_IPC_METHODS` (IPC secrets S4; invariant I62): the list of methods
 * the gateway refuses on an unproven connection is DERIVED from the handler sources, so a new
 * method that reads a secret-shaped parameter or returns a `secretResult(...)` fails CI until it
 * is listed (or exempted below with a reason). See `secret-ipc-drift.ts` for the derivation.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { SECRET_IPC_METHODS } from "../../packages/gateway/src/ipc/proof/secret-ipc-methods.ts";
import { isSecretShaped, scanSecretIpc } from "./secret-ipc-drift.ts";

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
  "extension.info":
    "reaches connector.auth's module only through connectorAuthUnavailableMessage (which flags a connector's auth command needs, for connector-requirement fix text); it takes no credential",
  "extension.install":
    "reaches connector.auth's module only through connectorAuthUnavailableMessage (connector-requirement fix text); it takes no credential",
  "extension.list":
    "reaches connector.auth's module only through connectorAuthUnavailableMessage (connector-requirement fix text); it takes no credential",
  "registry.install":
    "reaches connector.auth's module only through connectorAuthUnavailableMessage (connector-requirement fix text); it takes no credential",
};

/** Methods whose RESULT carries the secret (a params scan cannot see these). */
const RESULT_BORNE = ["vault.get", "clip.pair", "lan.openPairingWindow"];

const REPO = join(import.meta.dir, "..", "..");
const SRC = join(REPO, "packages", "gateway", "src");
const scan = scanSecretIpc(REPO, SRC, join(SRC, "ipc"));

type Summary = { reads: Set<string>; sites: string[]; returnsSecret: boolean; entries: string[] };
function summarise(s: ReturnType<typeof scanSecretIpc>): Map<string, Summary> {
  const out = new Map<string, Summary>();
  for (const a of s.attributions) {
    const m = out.get(a.method) ?? {
      reads: new Set<string>(),
      sites: [],
      returnsSecret: false,
      entries: [],
    };
    for (const r of a.secretReads) m.reads.add(r);
    m.sites.push(...a.readSites);
    m.returnsSecret ||= a.returnsSecret;
    m.entries.push(a.site);
    out.set(a.method, m);
  }
  return out;
}
const methods = summarise(scan);
const flagged = (m: Summary): boolean => m.reads.size > 0 || m.returnsSecret;

describe("SECRET_IPC_METHODS is derived from the handlers (I62 drift guard)", () => {
  test("the scan resolves the dispatch surface (it cannot pass by finding nothing)", () => {
    expect(scan.attributions.length).toBeGreaterThan(300);
    expect(methods.size).toBeGreaterThan(300);
  });

  test("every method that reads a secret-shaped param or returns secretResult(...) is listed or exempted", () => {
    const unlisted = [...methods]
      .filter(([name, m]) => flagged(m) && !SECRET_IPC_METHODS.has(name))
      .filter(([name]) => SECRET_SHAPED_BUT_NOT_SECRET[name] === undefined)
      .map(
        ([name, m]) =>
          `${name}: ${[...new Set(m.sites)].slice(0, 3).join("; ") || "returns secretResult"}`,
      );
    expect(unlisted).toEqual([]);
  });

  test("every secret-shaped read under ipc/ is reached by some dispatch entry", () => {
    // A read no handler reaches would otherwise vanish: an injected-object call or a dynamic path.
    expect(scan.unreachedReads).toEqual([]);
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

describe("the attributor on a fixture tree (every read and dispatch shape it must see)", () => {
  const root = mkdtempSync(join(tmpdir(), "nimbus-drift-fixture-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const write = (rel: string, body: string): void => {
    const p = join(root, "src", rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  };
  write(
    "outside/helper.ts",
    "export function readOutside(params: Record<string, unknown>) { return params['token']; }\n" +
      "export function vaultRecord(rec: Record<string, unknown>) { return rec['token']; }\n",
  );
  write(
    "ipc/handlers/impl.ts",
    "export function handleBarrel(p: Record<string, unknown>) { return p['webhookSecret']; }\n",
  );
  write("ipc/handlers/index.ts", 'export { handleBarrel } from "./impl.ts";\n');
  write(
    "ipc/factory.ts",
    "const KEY_FIELDS = ['apiKey'] as const;\n" +
      "export function keyAuth() { return (rec: Record<string, unknown>) => KEY_FIELDS.map((f) => rec[f]); }\n" +
      "export const builtByFactory = keyAuth();\n",
  );
  write(
    "ipc/rpc.ts",
    [
      'import { readOutside, vaultRecord } from "../outside/helper.ts";',
      'import { handleBarrel } from "./handlers/index.ts";',
      'import { builtByFactory } from "./factory.ts";',
      "declare const requireString: (r: unknown, k: string) => string;",
      "declare const secretResult: <T>(v: T) => T;",
      "export const MAP = {",
      "  'fx.bracket': (rec: Record<string, unknown>) => rec['api_key'],",
      "  'fx.destructure': ({ clientSecret }: { clientSecret: string }) => clientSecret,",
      "  'fx.typedProperty': (params: unknown) => (params as { apiToken?: string }).apiToken,",
      "  'fx.helperArg': (p: unknown) => requireString(p, 'privateKeyPem'),",
      "  'fx.outside': (params: Record<string, unknown>) => readOutside(params),",
      "  'fx.barrel': handleBarrel,",
      "  'fx.factory': builtByFactory,",
      "  'fx.result': () => secretResult('x'),",
      "  'fx.clean': (rec: Record<string, unknown>) => rec['label'],",
      "  'fx.vaultRecordOutside': (r: Record<string, unknown>) => vaultRecord(r),",
      "};",
      "export function sw(method: string, rec: Record<string, unknown>) {",
      "  switch (method) { case 'fx.case': return rec['password']; default: return undefined; }",
      "}",
      "export function iff(method: string, rec: Record<string, unknown>) {",
      "  if (method === 'fx.if' || method === 'fx.if2') return rec['refresh_token'];",
      "  return undefined;",
      "}",
      "export function orphan(store: { put(x: unknown): void }, rec: Record<string, unknown>) {",
      "  store.put(rec['accessToken']);",
      "}",
      "",
    ].join("\n"),
  );
  const fx = summarise(scanSecretIpc(root, join(root, "src"), join(root, "src", "ipc")));
  const readsOf = (m: string): string[] => [...(fx.get(m)?.reads ?? [])].sort();

  test("bracket, destructured, typed-property and helper-argument reads", () => {
    expect(readsOf("fx.bracket")).toEqual(["api_key"]);
    expect(readsOf("fx.destructure")).toEqual(["clientSecret"]);
    expect(readsOf("fx.typedProperty")).toEqual(["apiToken"]);
    expect(readsOf("fx.helperArg")).toEqual(["privateKeyPem"]);
  });

  test("calls into a helper outside ipc/, through a barrel, and into a factory-built handler", () => {
    expect(readsOf("fx.outside")).toEqual(["token"]);
    expect(readsOf("fx.barrel")).toEqual(["webhookSecret"]);
    expect(readsOf("fx.factory")).toEqual(["apiKey"]);
  });

  test("case labels, if (method === …) branches and the secretResult marker", () => {
    expect(readsOf("fx.case")).toEqual(["password"]);
    expect(readsOf("fx.if")).toEqual(["refresh_token"]);
    expect(readsOf("fx.if2")).toEqual(["refresh_token"]);
    expect(fx.get("fx.result")?.returnsSecret).toBe(true);
  });

  test("a clean handler, and a Vault record read outside ipc/, are not flagged", () => {
    expect(readsOf("fx.clean")).toEqual([]);
    expect(readsOf("fx.vaultRecordOutside")).toEqual([]);
  });

  test("a read no dispatch entry reaches is reported, not dropped", () => {
    const s = scanSecretIpc(root, join(root, "src"), join(root, "src", "ipc"));
    expect(s.unreachedReads.some((r) => r.endsWith(" accessToken"))).toBe(true);
  });
});

describe("isSecretShaped", () => {
  test("exact names, any case, with or without underscores", () => {
    for (const n of [
      "token",
      "password",
      "passphrase",
      "secrets",
      "value",
      "code",
      "recoverySeed",
      "apiKey",
      "api_key",
      "clientSecret",
      "client_secret",
      "privateKey",
      "accessKey",
      "secretKey",
      "appKey",
    ]) {
      expect(isSecretShaped(n), n).toBe(true);
    }
  });

  test("vendor-prefixed and suffixed names", () => {
    for (const n of [
      "personalAccessToken",
      "datadogApiKey",
      "azureClientSecret",
      "snowflakePrivateKey",
      "awsSecretAccessKey",
      "privateKeyPem",
      "webhookSecret",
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
      "keyPath",
    ]) {
      expect(isSecretShaped(n), n).toBe(false);
    }
  });
});
