import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import {
  asm,
  read,
  readAssembleFamily,
  readDirFiles,
} from "../../test/helpers/security-invariants.ts";
import { HITL_REQUIRED } from "../engine/executor.ts";

describe("I43 — an installed extension's code runs only through the verified spawn path", () => {
  // A real install through the installer and a real approval through `approveExtensionRun`, so the
  // row and the grant are exactly what production writes; then the REAL slot source (no injected
  // verifier) is asked to prepare a spawn. Nothing here spawns a process.
  const roots: string[] = [];
  const dbs: Database[] = [];
  afterEach(async () => {
    for (const db of dbs.splice(0)) db.close();
    for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
    const { signatureDisabledRegistry } = await import("../extensions/hard-disable.ts");
    signatureDisabledRegistry.reset();
  });

  test("source pin: prepareSpawn verifies through readVerifiedExtensionForSpawn BEFORE it builds the spec", async () => {
    const src = stripComments(await read("packages/gateway/src/extensions/extension-runtime.ts"));
    const fnAt = src.indexOf("export function createExtensionSlotSource(");
    expect(fnAt).toBeGreaterThan(-1);
    const body = src.slice(fnAt);
    // The verifier defaults to the real one; the `verify` seam is a test injection only.
    expect(body).toMatch(/const verify = deps\.verify \?\? readVerifiedExtensionForSpawn;/);
    const prepAt = body.indexOf("async prepareSpawn(");
    expect(prepAt).toBeGreaterThan(-1);
    const prep = body.slice(prepAt);
    const verifyAt = prep.indexOf("await verify(");
    const buildAt = prep.indexOf("buildExtensionSpawnSpec(");
    expect(verifyAt).toBeGreaterThan(-1);
    expect(buildAt).toBeGreaterThan(verifyAt);
    // Between the two, the VERIFIED tree is staged and its copy re-digested; the spec is built from
    // the STAGED value, never from the raw grant row or the unstaged install tree.
    const stageAt = prep.indexOf("stageVerifiedExtension(");
    expect(stageAt).toBeGreaterThan(verifyAt);
    expect(buildAt).toBeGreaterThan(stageAt);
    expect(prep).toMatch(/stageVerifiedExtension\(\s*verified,/);
    expect(prep).toMatch(/buildExtensionSpawnSpec\(staged,/);
    // The stage refuses unless the COPY's digest equals the verified digest, before it returns.
    const stage = stripComments(await read("packages/gateway/src/extensions/extension-stage.ts"));
    const stageFnAt = stage.indexOf("export function stageVerifiedExtension(");
    expect(stageFnAt).toBeGreaterThan(-1);
    const stageBody = stage.slice(stageFnAt);
    const digestAt = stageBody.indexOf("staged = digest(stagePath);");
    const checkAt = stageBody.search(
      /if \(staged !== v\.treeDigest\) \{\s*removeBestEffort\(stagePath\);\s*refuseTreeChanged\(/,
    );
    expect(digestAt).toBeGreaterThan(-1);
    expect(checkAt).toBeGreaterThan(digestAt);
    expect(stageBody.indexOf("return {", checkAt)).toBeGreaterThan(checkAt);
    expect(stage).toMatch(/const digest = deps\.treeDigest \?\? computeExtensionTreeDigest;/);
    // The spec is wrapped (I15) with the STAGE as the exact working directory — never the
    // long-lived per-policy leaf `wrapServerSpec` derives — and the manifest id is `ext.<serviceId>`.
    expect(src).toMatch(/return wrapServerSpecInCwd\(/);
    expect(src).not.toMatch(/\bwrapServerSpec\(/);
    // The stage is the cwd; the only fourth argument is the wrapper-only observation pair.
    expect(src).toMatch(
      /v\.stagePath,\s*observationWrapperEnv\(deps\.observationPrefix, v\),\s*\);/,
    );
    expect(prep).toMatch(/extensionStageRootFor\(deps\.sandboxDir, verified\.serviceId\)/);
    expect(src).toMatch(/id: `ext\.\$\{v\.serviceId\}`,/);
    // Production never injects a verifier: the one construction site passes no `verify`.
    const assemble = stripComments(
      await read("packages/gateway/src/platform/assemble/scheduler-mesh.ts"),
    );
    const callAt = assemble.indexOf("createExtensionSlotSource({");
    expect(callAt).toBeGreaterThan(-1);
    const call = assemble.slice(callAt, assemble.indexOf("})", callAt));
    expect(call).not.toMatch(/\bverify\b/);
    expect(assemble.indexOf("createExtensionSlotSource(", callAt + 1)).toBe(-1);
  });

  test("the spec builders are named only by extension-runtime.ts, and the spec is built once, inside prepareSpawn", async () => {
    // Both builders are exported (unit tests use them) and take a plain interface, so a second
    // production caller could build a launchable spec without the verifier. D33(a) cannot see that:
    // the sentinel stays in `platform/runtime-layout.ts` and `selfSpawn("extension"` in
    // `extension-launch-command.ts`, whose callers D38(b) confines to the two builders (this one
    // and the eval builder), so a second caller of THIS builder trips neither. Any mention elsewhere — a
    // call, an import, an aliased import — fails here.
    const files = await readDirFiles("packages/gateway/src");
    const builderRe = /\b(?:buildExtensionSpawnSpec|buildExtensionRuntimeManifest)\b/;
    const outside = files
      .filter((f) => f.rel !== "extensions/extension-runtime.ts")
      .filter((f) => builderRe.test(stripComments(f.contents)))
      .map((f) => f.rel);
    expect(outside).toEqual([]);
    const src = stripComments(await read("packages/gateway/src/extensions/extension-runtime.ts"));
    // Call sites, not definitions.
    const callsOf = (name: string): number[] =>
      [...src.matchAll(new RegExp(`(?<!function )\\b${name}\\(`, "g"))].map((m) => m.index);
    const specCalls = callsOf("buildExtensionSpawnSpec");
    expect(specCalls).toHaveLength(1);
    const prepAt = src.indexOf("async prepareSpawn(");
    expect(prepAt).toBeGreaterThan(-1);
    expect(specCalls[0]).toBeGreaterThan(prepAt);
    expect(specCalls[0]).toBeGreaterThan(src.indexOf("await verify(", prepAt));
    expect(specCalls[0]).toBeGreaterThan(src.indexOf("stageVerifiedExtension(", prepAt));
    // The stager is named only by its definition and by prepareSpawn, which calls it once.
    const stagerOutside = files
      .filter(
        (f) =>
          f.rel !== "extensions/extension-runtime.ts" && f.rel !== "extensions/extension-stage.ts",
      )
      .filter((f) => /\bstageVerifiedExtension\b/.test(stripComments(f.contents)))
      .map((f) => f.rel);
    expect(stagerOutside).toEqual([]);
    expect(callsOf("stageVerifiedExtension")).toHaveLength(1);
    // The manifest builder is called once, from inside the spec builder.
    const manifestCalls = callsOf("buildExtensionRuntimeManifest");
    expect(manifestCalls).toHaveLength(1);
    const specDefAt = src.indexOf("export function buildExtensionSpawnSpec(");
    expect(manifestCalls[0]).toBeGreaterThan(specDefAt);
    expect(manifestCalls[0]).toBeLessThan(src.indexOf("export type ExtensionSlotSourceDeps"));
  });

  test("source pin: the observation keys ride only wrapServerSpecInCwd's wrapper-only fourth argument, from a directory in no grant", async () => {
    const src = stripComments(await read("packages/gateway/src/extensions/extension-runtime.ts"));
    // The pair is built in one place, from exactly the two wrapper-only names.
    const fnAt = src.indexOf("function observationWrapperEnv(");
    expect(fnAt).toBeGreaterThan(-1);
    const fn = src.slice(fnAt, src.indexOf("\n}\n", fnAt));
    expect(fn).toMatch(/\[SANDBOX_OBSERVATION_FILE_ENV\]: prefix,/);
    expect(fn).toMatch(
      /\[SANDBOX_OBSERVATION_LABEL_ENV\]: JSON\.stringify\(\{\s*extensionId: v\.extensionId,\s*version: v\.version,?\s*\}\)/,
    );
    expect(src.match(/observationWrapperEnv\(/g) ?? []).toHaveLength(2);
    // prepareSpawn derives the prefix from the gateway's observation directory per spawn.
    const prep = src.slice(src.indexOf("async prepareSpawn("));
    expect(prep).toMatch(
      /observationPrefix: observationPrefixFor\(deps\.observationDir, staged\.serviceId\),/,
    );
    // wrapServerSpecInCwd accepts the two observation keys and nothing else.
    const wrap = stripComments(
      await read("packages/gateway/src/connectors/lazy-mesh/wrap-server-spec.ts"),
    );
    expect(wrap).toMatch(/if \(wrapperEnv !== undefined\) assertWrapperOnly\(wrapperEnv\);/);
    expect(wrap).toMatch(
      /const WRAPPER_ENV_KEYS: ReadonlySet<string> = new Set\(\[\s*SANDBOX_OBSERVATION_FILE_ENV,\s*SANDBOX_OBSERVATION_LABEL_ENV,\s*\]\);/,
    );
    expect(wrap).toMatch(
      /if \(!WRAPPER_ENV_KEYS\.has\(key\) \|\| !isSandboxWrapperOnlyEnv\(key\)\) \{\s*throw new Error\(/,
    );
    // The directory is the gateway's own: the runtime read paths never name it, and the slot
    // source gets it only as `observationDir`.
    const assemble = stripComments(
      await read("packages/gateway/src/platform/assemble/scheduler-mesh.ts"),
    );
    const callAt = assemble.indexOf("createExtensionSlotSource({");
    const call = assemble.slice(callAt, assemble.indexOf("})", callAt));
    expect(call).toMatch(/observationDir: extensionObservationDir,/);
    expect(call).toMatch(
      /runtimeReadPaths: \(\) => resolveRuntimeById\("bun"\)\.requiredReadPaths\(\),/,
    );
  });

  test("source pin: credential values reach the child ONLY as extensionProcessEnv's extra, read after verification", async () => {
    const src = stripComments(await read("packages/gateway/src/extensions/extension-runtime.ts"));
    // The spec's env is built in exactly one place, from the credential env and nothing else.
    expect(src.match(/\benv:/g) ?? []).toHaveLength(1);
    expect(src).toMatch(/\{ command, args, env: extensionProcessEnv\(deps\.credentialEnv\) \}/);
    expect(src.match(/extensionProcessEnv\(/g) ?? []).toHaveLength(1);
    // prepareSpawn reads the values for the VERIFIED credentials, after the verifier and before
    // staging, and hands them to the spec builder.
    const prepAt = src.indexOf("async prepareSpawn(");
    const prep = src.slice(prepAt);
    const readAt = prep.indexOf(
      "const credentialEnv = await readCredentialEnv(deps.vault, verified.credentials);",
    );
    expect(readAt).toBeGreaterThan(prep.indexOf("await verify("));
    expect(prep.indexOf("stageVerifiedExtension(")).toBeGreaterThan(readAt);
    expect(prep).toMatch(/buildExtensionSpawnSpec\(staged, \{[^}]*\bcredentialEnv,\s*\}\)/);
    // The Vault-reading helper has no other production caller.
    const files = await readDirFiles("packages/gateway/src");
    const readers = files
      .filter((f) => !f.rel.endsWith(".test.ts"))
      .filter((f) => /\breadCredentialEnv\(/.test(stripComments(f.contents)))
      .map((f) => f.rel)
      .sort();
    expect(readers).toEqual([
      "extensions/extension-credentials.ts",
      "extensions/extension-runtime.ts",
    ]);
    // The verifier re-resolves the credentials from the manifest it verified — through the ONE
    // derivation it shares with the approval (`resolvedCredentialsFor`), called only after the
    // manifest's hashes and publisher signature are verified — and compares them with the stored
    // grant, refusing RUN_CHANGED on any difference.
    const ver = stripComments(await read("packages/gateway/src/extensions/verified-extension.ts"));
    expect(ver).toMatch(
      /import \{[^}]*\bresolvedCredentialsFor\b[^}]*\} from "\.\/approve-run\.ts";/,
    );
    const verify = ver.slice(ver.indexOf("export async function readVerifiedExtensionForSpawn("));
    const hashesAt = verify.indexOf("assertHashesVerified(row);");
    const manifestAt = verify.indexOf("const manifest = readManifestTyped(row);");
    const signatureAt = verify.indexOf(
      "await assertPublisherSignature(deps.db, row, manifest, grant, deps.vault);",
    );
    const deriveAt = verify.search(
      /const \{ credentials \} = resolvedCredentialsFor\(\s*row,\s*manifest,\s*grant\.service_id,/,
    );
    const compareAt = verify.search(
      /if \(serializeRunCredentials\(credentials\) !== grant\.credentials_json\) \{\s*refuse\(\s*"ERR_EXTENSION_RUN_CHANGED",/,
    );
    for (const at of [hashesAt, manifestAt, signatureAt]) expect(at).toBeGreaterThan(-1);
    expect(deriveAt).toBeGreaterThan(Math.max(hashesAt, manifestAt, signatureAt));
    expect(compareAt).toBeGreaterThan(deriveAt);
    expect(verify.match(/resolvedCredentialsFor\(/g) ?? []).toHaveLength(1);
    // …and that derivation binds from the row and the manifest it is handed (the verified one).
    const approve = stripComments(await read("packages/gateway/src/extensions/approve-run.ts"));
    const derive = approve.slice(
      approve.indexOf("export function resolvedCredentialsFor("),
      approve.indexOf("export function currentRunCredentials("),
    );
    expect(derive).toMatch(
      /const binding = findContinuityBinding\(bindingInputFor\(row, manifest\), table\);/,
    );
    expect(derive).toMatch(/resolveRunCredentials\(manifest, serviceId, binding\)/);
  });

  test("the run grant is created only behind the executor-gated extension.run approval (I2 frozen set)", () => {
    expect(HITL_REQUIRED.has("extension.run")).toBe(true);
  });

  test("stopping an extension stops its mesh:ext: slot, keyed by extensionMeshKey", async () => {
    const lm = "packages/gateway/src/connectors/lazy-mesh/mesh/";
    const src = stripComments(await read(`${lm}extension-layer.ts`));
    const fnAt = src.indexOf("public async stopExtensionClient(");
    expect(fnAt).toBeGreaterThan(-1);
    const body = src.slice(fnAt, src.indexOf("\n  }\n", fnAt));
    expect(body).toContain("this.stopLazyClient(extensionMeshKey(");
  });

  test("D33(a): the real tree names the self-role only where allowed, and the checker does reject a stray one", async () => {
    const { checkExtensionRoleConfinement } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    const files = (await readDirFiles("packages/gateway/src")).map((f) => ({
      relPath: `packages/gateway/src/${f.rel}`,
      contents: f.contents,
    }));
    expect(files.length).toBeGreaterThan(100);
    expect(checkExtensionRoleConfinement(files)).toEqual([]);
    // Non-vacuous: the same checker flags a planted sentinel and a planted selfSpawn.
    const planted = checkExtensionRoleConfinement([
      { relPath: "packages/gateway/src/x/y.ts", contents: 'const r = "__nimbus-extension";\n' },
      { relPath: "packages/gateway/src/x/z.ts", contents: 'selfSpawn("extension", [p]);\n' },
    ]);
    expect(planted.map((v) => v.file)).toEqual([
      "packages/gateway/src/x/y.ts",
      "packages/gateway/src/x/z.ts",
    ]);
  });

  test("D34: the real tree confines the migration table, the migration grant and the extension.migrate consent, and the checker rejects strays", async () => {
    const { checkMigrationConfinement } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    const files = (await readDirFiles("packages/gateway/src")).map((f) => ({
      relPath: `packages/gateway/src/${f.rel}`,
      contents: f.contents,
    }));
    expect(files.length).toBeGreaterThan(100);
    // Premise: the confined names are really present in the scanned tree.
    const named = (re: RegExp) => files.filter((f) => re.test(f.contents)).length;
    expect(named(/\bconnector_migration\b/)).toBeGreaterThan(0);
    expect(named(/\bapproveMigratedExtensionRun\b/)).toBeGreaterThan(0);
    expect(named(/\bmigrationConsentViaGate\b/)).toBeGreaterThan(0);
    expect(checkMigrationConfinement(files)).toEqual([]);
    // Non-vacuous: the same checker flags one planted stray per clause.
    const planted = checkMigrationConfinement([
      {
        relPath: "packages/gateway/src/x/a.ts",
        contents: "db.run(\"UPDATE connector_migration SET state = 'approved'\");\n",
      },
      {
        relPath: "packages/gateway/src/x/b.ts",
        contents: "await approveMigratedExtensionRun(d, id);\n",
      },
      {
        relPath: "packages/gateway/src/x/c.ts",
        contents: 'gate({ type: "extension.migrate", payload });\n',
      },
    ]);
    expect(planted.map((v) => [v.file, v.rule])).toEqual([
      ["packages/gateway/src/x/a.ts", "migration-table-confined"],
      ["packages/gateway/src/x/b.ts", "migration-grant-callers"],
      ["packages/gateway/src/x/c.ts", "migration-consent-raisers"],
    ]);
  });

  test("D34 bound: inside dispatchers.ts only tryDispatchMigrationRpc reads the engine, and only migration-rpc.ts calls accept", async () => {
    // D34(c) exempts this file whole, and each dispatcher in it gets the ServerCtx carrying the
    // engine; a holder could pass `accept` its own consent, so pin where it is read and who calls it.
    const file = "packages/gateway/src/ipc/server/dispatchers/migration-rpcs.ts";
    const src = stripComments(await read(file));
    const reads = [...src.matchAll(/\bmigrationEngine\b/g)].map((m) => m.index ?? -1);
    expect(reads).toHaveLength(1);
    const fnAt = src.indexOf("export async function tryDispatchMigrationRpc(");
    expect(fnAt).toBeGreaterThan(-1);
    const fnEnd = src.indexOf("\n}\n", fnAt);
    expect(reads[0]).toBeGreaterThan(fnAt);
    expect(reads[0]).toBeLessThan(fnEnd);
    const acceptCallers = (await readDirFiles("packages/gateway/src"))
      .filter((f) => !f.rel.endsWith(".test.ts"))
      .filter((f) =>
        /\bengine\.accept\(|\bmigrationEngine\??\.accept\(/.test(stripComments(f.contents)),
      )
      .map((f) => f.rel);
    expect(acceptCallers).toEqual(["ipc/migration-rpc.ts"]);
  });

  test("assemble: no extension spawns until the boot verification pass ends; the gate resolves in its finally", async () => {
    const boot = await asm.code("assemble/extension-boot.ts");
    expect(boot).toMatch(
      /try\s*\{\s*await verifyExtensionsBestEffort\([^;]*\);\s*\}\s*finally\s*\{\s*extensionSpawnGate\.resolve\(\);\s*\}/,
    );
    // Resolved nowhere else in the assembly; the mesh is handed the gate's promise, the boot module the gate.
    const family = Object.values(await readAssembleFamily()).map((text) => stripComments(text));
    expect(family.join("\n").match(/extensionSpawnGate\.resolve\(/g) ?? []).toHaveLength(1);
    const src = await asm.code("assemble.ts");
    expect(src).toContain("extensionSpawnGate: extensionSpawnGate.promise,");
    const bootAt = src.indexOf("const extensionBoot = await bootExtensions({");
    expect(bootAt).toBeGreaterThan(src.indexOf("extensionSpawnGate: extensionSpawnGate.promise,"));
    expect(src.slice(bootAt, src.indexOf("\n  });", bootAt))).toMatch(/\n\s*extensionSpawnGate,\n/);
  });

  test("assemble: createSchedulerWithMesh receives the runtime switch computed by isExtensionRuntimeEnabled", async () => {
    const src = stripComments(await read("packages/gateway/src/platform/assemble.ts"));
    const computeAt = src.indexOf("const extensionRuntimeEnabled = isExtensionRuntimeEnabled(");
    expect(computeAt).toBeGreaterThan(-1);
    const callAt = src.indexOf("await createSchedulerWithMesh({");
    expect(callAt).toBeGreaterThan(computeAt);
    const call = src.slice(callAt, src.indexOf("});", callAt));
    expect(call).toMatch(/\n\s*extensionRuntimeEnabled(?:: extensionRuntimeEnabled)?,\s*\n/);
    expect(call).not.toMatch(/extensionRuntimeEnabled:\s*(?:true|!|\()/);
  });
});
