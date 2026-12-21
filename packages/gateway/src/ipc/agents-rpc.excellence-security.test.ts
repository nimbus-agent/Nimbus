import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb, NOW } from "../agents/_lib/__fixtures__/security-seed.ts";
import { EXCELLENCE_SECURITY_REFUSAL } from "../agents/_lib/excellence-disclosures.ts";
import type { ExcellenceBrief } from "../agents/_lib/excellence-types.ts";
import type { SynthesisRunner } from "../agents/_lib/synthesis-llm.ts";
import { dbExec } from "../db/write.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import {
  excellenceCarriesSecurity,
  excellenceSecurityAllowed,
} from "./_lib/excellence-security-caller.ts";
import { dispatchAgentsRpc } from "./agents-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function configDir(toml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-excellence-sec-"));
  dirs.push(dir);
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  return dir;
}

const DECLARED = '[metrics.dora.checkout]\nrepos = ["github:acme/checkout"]\n';
const PROJECT_REPOS = '[security.project_repos]\n"snyk:proj-1" = "github:acme/checkout"\n';

/** A Snyk critical that names no repository: only `[security.project_repos]` attributes it. */
function seedProjectFinding(db: Database): void {
  upsertIndexedItem(db, {
    service: "snyk",
    type: "vulnerability",
    externalId: "P1",
    title: "vuln P1",
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata: {
      severity: "Critical",
      advisory_ids: ["CVE-2024-77"],
      affected_package: "lodash",
      ecosystem: "npm",
      project_id: "proj-1",
      ignored: false,
    },
  });
}

/** A runner that never rewrites (no provider), so the deterministic brief stands. */
const NO_PROVIDER: SynthesisRunner = {
  run: async () => ({ ok: false, reason: "no_eligible_provider" }),
};

async function brief(
  db: Database,
  caller: { clientId: string; kind: ClientKind } | undefined,
  toml = DECLARED,
  extra: { runner?: SynthesisRunner; runnerLocalOnly?: boolean } = {},
): Promise<ExcellenceBrief> {
  const seen: { method: string; params: unknown }[] = [];
  const ctx = {
    db,
    notify: (method: string, p: unknown) => seen.push({ method, params: p }),
    configDir: configDir(toml),
    ...(caller === undefined ? {} : { caller }),
    ...extra,
  };
  expect((await dispatchAgentsRpc("agents.excellence", {}, ctx)).kind).toBe("hit");
  for (let i = 0; i < 200 && seen.length === 0; i++) await Bun.sleep(10);
  expect(seen[0]?.method).toBe("excellence.briefReady");
  const first = seen[0];
  if (first === undefined) throw new Error("no excellence.briefReady");
  return (first.params as { findings: ExcellenceBrief }).findings;
}

const REFUSED: ClientKind[] = ["mcp", "http", "chatops", "fleet", "editor", "push", "unknown"];

describe("excellenceSecurityAllowed", () => {
  test("only cli and ui; a missing caller and every other kind are refused", () => {
    expect(excellenceSecurityAllowed({ kind: "cli" })).toBe(true);
    expect(excellenceSecurityAllowed({ kind: "ui" })).toBe(true);
    expect(excellenceSecurityAllowed(undefined)).toBe(false);
    for (const kind of REFUSED) expect(excellenceSecurityAllowed({ kind })).toBe(false);
    expect(excellenceCarriesSecurity("agents.excellence", { kind: "cli" })).toBe(true);
    expect(excellenceCarriesSecurity("agents.excellence", { kind: "mcp" })).toBe(false);
    expect(excellenceCarriesSecurity("agents.ownership", { kind: "cli" })).toBe(false);
  });
});

describe("handleExcellence — the security lane", () => {
  test("[security.project_repos] attributes a finding to the declared service for the owner's CLI", async () => {
    const db = freshDb();
    seedProjectFinding(db);
    const b = await brief(db, { clientId: "c1", kind: "cli" }, DECLARED + PROJECT_REPOS);
    expect(b.security.ok && b.security.value).toEqual([
      {
        id: "checkout",
        kind: "counts",
        critical: 1,
        high: 0,
        oldestCritical: { firstSeenMs: NOW, label: "CVE-2024-77" },
        shared: [],
        uncoveredRepos: [],
      },
    ]);
    // Without the mapping the same finding is not the service's: no scanner data, never 0.
    const unmapped = await brief(db, { clientId: "c1", kind: "ui" });
    expect(unmapped.security).toEqual({
      ok: true,
      value: [{ id: "checkout", kind: "no_scanner_data" }],
    });
  });

  test("every non-owner caller kind, and a missing caller, gets the refusal and no security read", async () => {
    const db = freshDb();
    // Any security read would now throw and surface as that error, not as the refusal.
    dbExec(db, "DROP TABLE security_finding");
    for (const kind of REFUSED) {
      const b = await brief(db, { clientId: "x", kind });
      expect({ kind, security: b.security }).toEqual({
        kind,
        security: { ok: false, reason: EXCELLENCE_SECURITY_REFUSAL },
      });
      expect(b.change.ok).toBe(true);
    }
    expect((await brief(db, undefined)).security).toEqual({
      ok: false,
      reason: EXCELLENCE_SECURITY_REFUSAL,
    });
    // The owner's CLI does read (and here reports the missing table as the lane's reason).
    const owner = await brief(db, { clientId: "c1", kind: "cli" });
    expect(owner.security.ok ? "" : owner.security.reason).toMatch(/security_finding/);
  });

  test("an owner caller whose runner is not marked local-only gets the refusal and no security read (X2 by construction)", async () => {
    const db = freshDb();
    dbExec(db, "DROP TABLE security_finding");
    const cli = { clientId: "c1", kind: "cli" as const };
    const unmarked = await brief(db, cli, DECLARED, { runner: NO_PROVIDER });
    expect(unmarked.security).toEqual({ ok: false, reason: EXCELLENCE_SECURITY_REFUSAL });
    const notLocal = await brief(db, cli, DECLARED, {
      runner: NO_PROVIDER,
      runnerLocalOnly: false,
    });
    expect(notLocal.security).toEqual({ ok: false, reason: EXCELLENCE_SECURITY_REFUSAL });
    // Marked local-only, the lane is read (and reports the dropped table).
    const local = await brief(db, cli, DECLARED, { runner: NO_PROVIDER, runnerLocalOnly: true });
    expect(local.security.ok ? "" : local.security.reason).toMatch(/security_finding/);
  });

  test("a malformed [security.project_repos] entry is skipped; the lane and the others still render", async () => {
    const db = freshDb();
    seedProjectFinding(db);
    const toml = `${DECLARED}[security.project_repos]\n"snyk:bad" = "jenkins:nope"\n"snyk:proj-1" = "github:acme/checkout"\n`;
    const b = await brief(db, { clientId: "c1", kind: "cli" }, toml);
    expect(b.security.ok && b.security.value[0]).toMatchObject({ kind: "counts", critical: 1 });
    expect(b.change.ok && b.flags.ok && b.incidents.ok).toBe(true);
  });
});
