import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkWrapServerSpecInvariant } from "../../../../scripts/structure-audit/check-nimbus-invariants.ts";
import { REPO_ROOT, read } from "../../test/helpers/security-invariants.ts";

describe("I15 — SandboxRunner is intrinsic to every extension spawn", () => {
  test("sandbox-runner.ts exports SandboxRunner + createSandboxRunner", async () => {
    const src = await read("packages/gateway/src/platform/sandbox/sandbox-runner.ts");
    expect(src).toMatch(/export interface SandboxRunner\b/);
    expect(src).toMatch(/export async function createSandboxRunner\b/);
  });

  test("sandbox-wrapper.ts wires sandboxRunner.spawn at the wrapper entrypoint", async () => {
    const src = await read("packages/gateway/src/platform/sandbox/sandbox-wrapper.ts");
    expect(src).toMatch(/createSandboxRunner/);
    expect(src).toMatch(/runner\.spawn\s*\(/);
  });

  test("no sandboxed spawn runs in the data or config directory", async () => {
    for (const rel of ["platform/assemble/team-credentials.ts", "connectors/lazy-mesh/mesh.ts"]) {
      const src = await read(`packages/gateway/src/${rel}`);
      expect(src).not.toMatch(/sandboxCwd:\s*paths\.dataDir/);
      expect(src).not.toMatch(/\bcwd:\s*paths\.(dataDir|configDir)/);
      expect(src).toMatch(/sandboxCwd:\s*paths\.sandboxDir/);
    }
    const wrap = await read("packages/gateway/src/connectors/lazy-mesh/wrap-server-spec.ts");
    expect(wrap).toMatch(/sandboxCwdFor\(/);
  });

  test("wrap-server-spec.ts exports wrapServerSpec", async () => {
    const src = await read("packages/gateway/src/connectors/lazy-mesh/wrap-server-spec.ts");
    expect(src).toMatch(/export function wrapServerSpec\b/);
  });

  test("the policy wire has ONE definition, so the producer and the wrapper cannot drift", async () => {
    // wrapServerSpec WRITES the policy env var; runSandboxWrapper READS it. They used to hardcode
    // the same string literal independently, which is two copies of one contract — and the drift
    // is silent in the worst direction: rename one side and the producer keeps setting a variable
    // nobody reads, while the wrapper aborts with "<name> not set", which reads as a misconfigured
    // environment rather than a broken build. Both now import the constant, so the mismatch is
    // unrepresentable rather than merely untested. Assert the IMPORT and the USE, not the literal —
    // matching the literal would pass on exactly the hardcoded copies this replaced.
    const producer = await read("packages/gateway/src/connectors/lazy-mesh/wrap-server-spec.ts");
    const consumer = await read("packages/gateway/src/platform/sandbox/sandbox-wrapper.ts");
    for (const src of [producer, consumer]) {
      expect(src).toMatch(/SANDBOX_POLICY_ENV/);
      expect(src).toMatch(/SANDBOX_CWD_ENV/);
      expect(src).toMatch(/from "[^"]*sandbox-policy\.ts"/);
      // Strip comments: both files legitimately NAME the variable in prose while explaining it.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(code).not.toMatch(/"NIMBUS_SANDBOX_(POLICY_JSON|CWD)"/);
    }
    // The policy is always policyFromManifest(manifest), plus (only for wrapIacServerSpec) the one
    // `iacProfile` flag; nothing else is spread into it.
    expect(producer).toMatch(
      /\[SANDBOX_POLICY_ENV\]:\s*JSON\.stringify\(\{\s*\.\.\.policyFromManifest\(manifest\),\s*\.\.\.\(iacProfile \? \{ iacProfile: true \} : \{\}\),\s*\}\)/,
    );
    expect(consumer).toMatch(/process\.env\[SANDBOX_POLICY_ENV\]/);
  });

  test("the wrapper VALIDATES the policy it receives, never casts it", async () => {
    // The payload crosses a process boundary, so it is `unknown` (non-negotiable 7) regardless of
    // who set it. A bare `as SandboxPolicy` let a malformed permission field reach the runner and
    // surface as a raw TypeError from inside decideNetworkMode — fail-closed, but diagnosing the
    // wrong layer. The negative assertion is the load-bearing half: parseSandboxPolicy could be
    // imported and then not used on this path.
    const src = await read("packages/gateway/src/platform/sandbox/sandbox-wrapper.ts");
    expect(src).toMatch(/parseSandboxPolicy\(policyJson\)/);
    expect(src).not.toMatch(/JSON\.parse\([^)]*\)\s+as\s+SandboxPolicy/);
  });

  test("wrapServerSpec routes the sandbox hop through selfSpawn, carrying the inner command", async () => {
    // The I15 wrapper used to be `process.execPath` + a path to sandbox-wrapper.ts, which does not
    // exist inside a compiled binary. It now re-executes the gateway in its `__nimbus-sandbox`
    // role. Assert the new mechanism so a regression to a source-path spawn fails here, not in a
    // released binary.
    const src = await read("packages/gateway/src/connectors/lazy-mesh/wrap-server-spec.ts");
    expect(src).toMatch(
      /selfSpawn\(\s*"sandbox"\s*,\s*\[\s*spec\.command\s*,\s*\.\.\.spec\.args\s*\]/,
    );
    // Strip comments before the negative assertion: the docblock legitimately NAMES the old
    // sandbox-wrapper.ts path while explaining why it is gone. Asserting against prose would fail
    // on an accurate comment and pass on a regression that quietly restored the source-path spawn.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/sandbox-wrapper\.ts/);
  });

  test("every ServerSpec literal under lazy-mesh is enclosed by a wrapping call", async () => {
    // This used to be a four-file loop asserting `expect(src).toMatch(/wrapServerSpec\s*\(/)` —
    // one TOKEN, anywhere in the file. Two things were wrong with it.
    //
    // Granularity: `connector-spawns.ts` funnels 26 MCPClient spawns through a single `wrap`
    // helper, so its `wrapServerSpec(` token survives ANY per-site removal. Dropping the wrapper
    // from one connector left the file matching, the static D10 rule matching (it short-circuited
    // per file too), and that connector's spawner test green — none of the 15 affected spawner
    // describes assert `.command`. The child would run with a live OAuth token in its env and no
    // landlock/seccomp/seatbelt profile, past three green gates.
    //
    // Coverage: the hardcoded four omitted `chatops-bot-spawn.ts`, which has two real spawn sites.
    // A hand-maintained file list is a second thing to keep in sync, and it had already drifted.
    //
    // So this now derives the sites and delegates to the same per-site checker the static rule
    // uses, over every production file in the directory — including any added later.
    const dir = resolve(REPO_ROOT, "packages/gateway/src/connectors/lazy-mesh");
    const files = (await readdir(dir, { recursive: true })).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
    );
    const entries = await Promise.all(
      files.map(async (f) => ({
        relPath: `packages/gateway/src/connectors/lazy-mesh/${f.replaceAll("\\", "/")}`,
        contents: await readFile(resolve(dir, f), "utf8"),
      })),
    );

    // Non-vacuity first: an empty or mis-globbed scan satisfies `toHaveLength(0)` just as well as
    // a compliant tree, and the whole point of this block is that a silently-empty check reads
    // identical to a passing one.
    const specSites = entries.reduce(
      (n, e) => n + (e.contents.match(/\.\.\.\s*connectorSpawn\s*\(/g) ?? []).length,
      0,
    );
    expect(entries.length).toBeGreaterThanOrEqual(13);
    expect(specSites).toBeGreaterThanOrEqual(70);

    expect(checkWrapServerSpecInvariant(entries)).toEqual([]);
  });
});
