import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { REPO_ROOT, read } from "../../test/helpers/security-invariants.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { type LocalBaseline, PolicyGate } from "../policy/policy-gate.ts";
import { signPolicy } from "../policy/policy-signing.ts";
import { PolicyStore } from "../policy/policy-store.ts";
import { encodeBase64 } from "../util/base64.ts";
import { generateEd25519Keypair } from "../util/ed25519.ts";

describe("I22 — org policy applied only from a signature-verified bundle, monotonic-stricter", () => {
  const baseline: LocalBaseline = {
    retentionDays: 7,
    hitlRequired: new Set(["git.force_push_main"]),
    quorum: new Map(),
    capabilitiesDisabled: new Set(),
  };

  function gateWith(toml: string, sig: string, pubkeyB64: string): PolicyGate {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const store = new PolicyStore(db);
    store.pinAnchorPubkey(pubkeyB64, "manual", 1);
    store.persist({ toml, sig, org: "acme", version: 1, source: "peer", fetchedAt: 1 });
    return new PolicyGate(store, baseline);
  }

  // The ai_v2 capability lockoff rides on I22's enforced view, so it needs I22's coverage too.
  test("(cap-1) a SIGNATURE-VERIFIED policy disabling code_execution reaches EnforcedPolicy", () => {
    const kp = generateEd25519Keypair();
    const toml = `[policy]
version=1
org="acme"
[policy.capabilities.ai_v2]
code_execution=false
`;
    const gate = gateWith(
      toml,
      signPolicy(toml, encodeBase64(kp.privkey)),
      encodeBase64(kp.pubkey),
    );
    expect(gate.enforced().capabilitiesDisabled.has("code_execution")).toBe(true);
  });

  test("(cap-2) a TAMPERED policy cannot disable a capability", () => {
    // Same signature, body flipped. Rejected wholesale, so the gate falls back to the baseline
    // rather than honouring any value the forged body carried.
    const kp = generateEd25519Keypair();
    const good = `[policy]
version=1
org="acme"
[policy.capabilities.ai_v2]
code_execution=false
`;
    const sig = signPolicy(good, encodeBase64(kp.privkey));
    const forged = good.replace("version=1", "version=2");
    const gate = gateWith(forged, sig, encodeBase64(kp.pubkey));
    expect(gate.enforced().capabilitiesDisabled.has("code_execution")).toBe(false);
  });

  test("(cap-3) a capability disabled in the LOCAL baseline survives any policy", () => {
    // Resolution is a union, so no value a policy can carry removes an entry -- including a validly
    // signed `= true`, which parses to "disables nothing" rather than to a grant.
    const kp = generateEd25519Keypair();
    const toml = `[policy]
version=1
org="acme"
[policy.capabilities.ai_v2]
code_execution=true
`;
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const store = new PolicyStore(db);
    store.pinAnchorPubkey(encodeBase64(kp.pubkey), "manual", 1);
    store.persist({
      toml,
      sig: signPolicy(toml, encodeBase64(kp.privkey)),
      org: "acme",
      version: 1,
      source: "peer",
      fetchedAt: 1,
    });
    const locked = new PolicyGate(store, {
      ...baseline,
      capabilitiesDisabled: new Set(["code_execution"]),
    });
    expect(locked.enforced().capabilitiesDisabled.has("code_execution")).toBe(true);
  });

  test("(cap-5) connector_write_model_access is an ai_v2 capability and its accessor fails closed", async () => {
    const { AI_V2_CAPABILITIES } = await import("../policy/types.ts");
    const { isConnectorWriteModelAccessEnabled } = await import(
      "../connectors/connector-writes/model-write-capability.ts"
    );
    expect([...AI_V2_CAPABILITIES]).toContain("connector_write_model_access");
    expect(isConnectorWriteModelAccessEnabled(undefined)).toBe(false);
    expect(
      isConnectorWriteModelAccessEnabled({
        capabilitiesDisabled: new Set(["connector_write_model_access"]),
      }),
    ).toBe(false);
    expect(isConnectorWriteModelAccessEnabled({ capabilitiesDisabled: new Set() })).toBe(true);
  });

  test("(cap-4) a signed user_mcp_model_access lockoff empties the model's user-MCP tool source", async () => {
    // The seventh ai_v2 name. Driven end to end over a REAL signed policy and a REAL migrated
    // user_mcp_connector table: a `--model` server that IS listed under an ungoverned gate is NOT
    // listed once the verified policy disables the capability (I42's org-policy lock-off).
    const { listPolicyGatedModelAccessibleUserMcpIds } = await import(
      "../connectors/user-mcp-model-capability.ts"
    );
    const { insertUserMcpConnector } = await import("../connectors/user-mcp-store.ts");
    const index = new Database(":memory:");
    LocalIndex.ensureSchema(index);
    insertUserMcpConnector(index, {
      service_id: "mcp_notes",
      command: "bun",
      args_json: "[]",
      read_paths_json: "[]",
      net_hosts_json: "[]",
      model_access: 1,
    });
    const kp = generateEd25519Keypair();
    const pub = encodeBase64(kp.pubkey);
    const allowToml = `[policy]\nversion=1\norg="acme"\n`;
    const allow = gateWith(allowToml, signPolicy(allowToml, encodeBase64(kp.privkey)), pub);
    // Non-vacuity: the same server IS offered when the policy does not lock it off.
    expect(listPolicyGatedModelAccessibleUserMcpIds(index, allow.enforced())).toEqual([
      "mcp_notes",
    ]);
    const lockToml = `[policy]\nversion=1\norg="acme"\n[policy.capabilities.ai_v2]\nuser_mcp_model_access=false\n`;
    const lock = gateWith(lockToml, signPolicy(lockToml, encodeBase64(kp.privkey)), pub);
    expect(lock.enforced().capabilitiesDisabled.has("user_mcp_model_access")).toBe(true);
    expect(listPolicyGatedModelAccessibleUserMcpIds(index, lock.enforced())).toEqual([]);
    // The same signed lock-off empties the extension half of the engine agent's source too (one
    // shared switch). Non-vacuity again: the extension IS listed under the allowing policy.
    const { listPolicyGatedModelAccessibleOwnerCodeServerIds } = await import(
      "../connectors/user-mcp-model-capability.ts"
    );
    const { insertExtensionRow, setExtensionTreeDigest } = await import(
      "../automation/extension-store.ts"
    );
    const { upsertRunGrant } = await import("../extensions/run-grant-store.ts");
    insertExtensionRow(index, {
      id: "com.example.notes",
      version: "1.0.0",
      install_path: "/x",
      manifest_hash: "m",
      entry_hash: "e",
      installed_at: 1,
      last_verified_at: 1,
    });
    setExtensionTreeDigest(index, "com.example.notes", "d".repeat(64));
    upsertRunGrant(index, {
      extension_id: "com.example.notes",
      service_id: "ext_com_example_notes",
      version: "1.0.0",
      tree_digest: "d".repeat(64),
      permissions_json: '{"network":[],"read":[],"write":[]}',
      model_access: 1,
      approved_at: 1,
      credentials_json: "{}",
    });
    expect(
      listPolicyGatedModelAccessibleOwnerCodeServerIds(index, allow.enforced(), () => false),
    ).toEqual(["mcp_notes", "ext_com_example_notes"]);
    expect(
      listPolicyGatedModelAccessibleOwnerCodeServerIds(index, lock.enforced(), () => false),
    ).toEqual([]);
    index.close();
  });

  test("(a) a tampered policy is rejected; the gate stays ungoverned (falls back to baseline)", () => {
    const kp = generateEd25519Keypair();
    const good = `[policy]\nversion=1\norg="acme"\n[policy.retention]\nmin_days=30\n`;
    const sig = signPolicy(good, encodeBase64(kp.privkey));
    const tampered = good.replace("min_days=30", "min_days=99");
    const gate = gateWith(tampered, sig, encodeBase64(kp.pubkey));
    expect(gate.status().signatureValid).toBe(false);
    expect(gate.enforced().retentionDays).toBe(7); // baseline, NOT 99
  });

  test("(c) every production ToolExecutor is handed a policy overlay — none defaults silently", async () => {
    // I22's resolution has always been correct and, until 2026-08-16, entirely unread:
    // `EnforcedPolicy.hitlRequired` was computed as a monotonic union and `isHitlRequiredByPolicy`
    // existed to read it, with ZERO production callers. An admin could sign
    // `[policy.hitl] require = [...]`, watch it verify, and get no gate — the B1
    // "defined but never wired" shape, on a documented invariant.
    //
    // Now that `gate()` consults it, the risk moves to partial wiring: one executor built without
    // the overlay is a hole that looks exactly like the rest of the system working. So this pins
    // that EVERY production construction site states its choice — the real overlay, or the named
    // `NO_POLICY_OVERLAY`. Same reason `NULL_EGRESS_SINK` is named rather than `undefined` (I29):
    // a site that simply forgot should be visible, not defaulted.
    const root = resolve(REPO_ROOT, "packages/gateway/src");
    const sites: { file: string; args: string }[] = [];
    for (const f of await readdir(root, { recursive: true })) {
      const rel = `packages/gateway/src/${f.replaceAll("\\", "/")}`;
      if (!rel.endsWith(".ts") || rel.endsWith(".test.ts")) continue;
      // Comments stripped first. Without it the sweep matches `executor.ts`'s own doc comment,
      // which SAYS `new ToolExecutor(...)` while explaining this very rule — a source-scanning
      // guard reporting on prose about itself. (It did, on the first run.)
      const src = stripComments(await readFile(resolve(REPO_ROOT, rel), "utf8"));
      let at = src.indexOf("new ToolExecutor(");
      while (at !== -1) {
        // Balanced scan: the argument list routinely contains nested calls such as
        // `makeEgressSink(index.getDatabase())`, which a non-nesting regex truncates.
        let depth = 0;
        let end = at + "new ToolExecutor".length;
        for (; end < src.length; end++) {
          const c = src[end];
          if (c === "(") depth++;
          else if (c === ")") {
            depth--;
            if (depth === 0) break;
          }
        }
        sites.push({ file: rel, args: src.slice(at, end + 1) });
        at = src.indexOf("new ToolExecutor(", end);
      }
    }

    // Non-vacuity: an empty sweep satisfies the filter below just as well as full compliance.
    expect(sites.length).toBeGreaterThanOrEqual(11);

    const unwired = sites
      .filter((s) => !/NO_POLICY_OVERLAY|policyHitl|isHitlRequiredByPolicy/.test(s.args))
      .map((s) => s.file);
    expect(unwired).toEqual([]);
  });

  test("(d) gate() ORs the overlay with the frozen set — it can add, never replace", async () => {
    // The behavioural proof lives in engine/executor-policy-hitl.test.ts. This is the shape
    // assertion that catches the refactor that would invert it: an `&&`, a ternary, or an
    // assignment would each turn a tighten-only ratchet into something a policy can loosen, which
    // is precisely what I2 says must be impossible.
    const src = await read("packages/gateway/src/engine/executor.ts");
    // I42's user-MCP floor sits between the two operands (also an OR), so the policy overlay is
    // still the LAST disjunct and never the only one.
    expect(src).toMatch(
      /const requiresHITL =\s*HITL_REQUIRED\.has\(action\.type\)\s*\|\|\s*isUserMcpActionType\(action\.type\)\s*\|\|\s*this\.requiredByPolicy\(action\.type\);/,
    );
  });

  test("(b) a valid policy below baseline cannot weaken HITL/quorum/retention", () => {
    const kp = generateEd25519Keypair();
    const toml = `[policy]\nversion=1\norg="acme"\n[policy.retention]\nmin_days=3\n[policy.hitl]\nrequire=[]\n`;
    const gate = gateWith(
      toml,
      signPolicy(toml, encodeBase64(kp.privkey)),
      encodeBase64(kp.pubkey),
    );
    expect(gate.enforced().retentionDays).toBe(7);
    expect(gate.enforced().hitlRequired.has("git.force_push_main")).toBe(true);
  });

  test("I22: multimodal_input is enforced, not merely listed", async () => {
    // Through PR 1 this capability was a real AI_V2_CAPABILITIES member whose lockoff did
    // nothing, because the dispatcher hardcoded `capabilityDisabled: false`. Every member but
    // the config-forward `local_finetuning` must now reach a gate (`user_mcp_model_access`'s is
    // pinned by `(cap-4)` above and the I42 block).
    // `read()`, not a bare relative `Bun.file("packages/...")`: CI's coverage job `cd`s into
    // `packages/gateway` before running `bun test`, so a cwd-relative path ENOENTs there while
    // resolving fine from the repo root. That is why this helper exists.
    const dispatchers = await read("packages/gateway/src/ipc/server/dispatchers/media-rpcs.ts");
    expect(dispatchers).toContain("capabilitiesDisabled.has(MULTIMODAL_CAPABILITY)");
    const assemble = await read("packages/gateway/src/platform/assemble.ts");
    expect(assemble).toContain("ipcOpts.mediaRpcCtx");
  });
});
