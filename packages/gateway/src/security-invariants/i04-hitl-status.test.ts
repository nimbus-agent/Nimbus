import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { REPO_ROOT, read } from "../../test/helpers/security-invariants.ts";

describe("I4 — hitlStatus is consent-output-only in production paths", () => {
  /**
   * Files permitted to write `hitlStatus: "approved"` inline, each because the row RECORDS a
   * consent decision that a gate has already made on that exact path. Every entry was checked
   * against its gate, not assumed — an allowlist whose members were never verified is how a guard
   * becomes a laundering mechanism for the thing it polices.
   *
   * This is deliberately NOT the list of files that currently contain the string. `reindex.ts`
   * was on that list and is not here: its row sat on a path where the gate is structurally never
   * entered, so it was recording an approval that never happened. It now writes `not_required`.
   */
  const APPROVED_ROW_IS_EARNED: ReadonlyMap<string, string> = new Map([
    ["packages/gateway/src/egress/egress-prune.ts", "egress.prune ∈ HITL_REQUIRED (I2 frozen set)"],
    [
      "packages/gateway/src/egress/share-egress.ts",
      "share.http.send is the ledger row of a share whose share.publish createShare has just had approved (I27); the test below pins that path",
    ],
    [
      "packages/gateway/src/extensions/install-from-local/plan-install.ts",
      "extension.install_complete records the executor-gated extension.install approval (approve hook)",
    ],
    [
      "packages/gateway/src/ipc/federation-rpc/purge.ts",
      "federation.purge records the consent-broker HITL decision in the same handler",
    ],
    ["packages/gateway/src/share/share-gate.ts", "share.publish ∈ HITL_REQUIRED (I27 origin)"],
    [
      "packages/gateway/src/share/share-forward.ts",
      "share.publish ∈ HITL_REQUIRED (I27 re-forward)",
    ],
  ]);

  test('no production file outside the earned set hardcodes hitlStatus: "approved"', async () => {
    // The entire enforcement of I4 used to be one `read()` of `commands/data-delete.ts` and one
    // `not.toMatch`. Adding the string to ANY other file was invisible to CI — and one had:
    // `connectors/reindex.ts` forged an `approved` row on the ungated metadata_only path. There is
    // no static D-rule for I4 either, so that single grep was the whole of it.
    const offenders: string[] = [];
    for (const pkg of ["gateway", "cli", "ui"]) {
      const root = resolve(REPO_ROOT, "packages", pkg, "src");
      for (const f of await readdir(root, { recursive: true })) {
        const rel = `packages/${pkg}/src/${f.replaceAll("\\", "/")}`;
        // `.tsx` too. A `.ts`-only filter skipped 60 production files — 53 under `packages/ui/src`
        // and 7 under `packages/cli/src` — which is where an IPC-shaped audit row is most likely
        // to be hand-built in the first place.
        const isProdSource =
          (rel.endsWith(".ts") || rel.endsWith(".tsx")) &&
          !rel.endsWith(".test.ts") &&
          !rel.endsWith(".test.tsx") &&
          !rel.endsWith(".d.ts");
        if (!isProdSource) continue;
        if (APPROVED_ROW_IS_EARNED.has(rel)) continue;
        const src = await readFile(resolve(REPO_ROOT, rel), "utf8");
        // The union TYPE (`hitlStatus: "approved" | "rejected" | "not_required"`) is a declaration,
        // not an assignment, and appears in executor.ts / types.ts / local-index.ts by design.
        if (/hitlStatus:\s*"approved"(?!\s*\|)/.test(src)) offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("every earned entry still contains the row it is exempted for", async () => {
    // The other direction. An exemption for a file that no longer writes the row is dead weight
    // that quietly re-permits the string if the file is later reused for something else — the
    // same way a stale allowlist entry outlives the reason it was added.
    const stale: string[] = [];
    for (const [rel] of APPROVED_ROW_IS_EARNED) {
      const src = await readFile(resolve(REPO_ROOT, rel), "utf8");
      if (!/hitlStatus:\s*"approved"/.test(src)) stale.push(rel);
    }
    expect(stale).toEqual([]);
  });
});

describe("I4 — the ledger row of a sent share repeats an approval that was given", () => {
  test("only share.create sends a share, after createShare answered ok", async () => {
    // Static D22 (`share-send-confined`) keeps `sendShare` out of every other file; that a declined share
    // makes no row and no request is a behaviour test in `ipc/share-rpc.egress.test.ts`.
    const src = stripComments(await read("packages/gateway/src/ipc/share-rpc.ts"));
    expect(src.split("sendShare(")).toHaveLength(2);
    expect(src.split("emitHttp(")).toHaveLength(3);
    expect(src).toMatch(
      /async function emitHttp\([^)]*\): Promise<void> \{(?:(?!\n\}\n)[\s\S])*sendShare\(/,
    );
    const steps = [
      "const result = await createShare(",
      'if (result.status !== "ok") {\n      return { status: "rejected" } as const;\n    }',
      "await emitHttp(ctx, result.share, json);",
    ].map((s) => src.indexOf(s));
    expect(steps[0]).toBeGreaterThan(0);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });

  test("the row is the only one of the share class that says approved", async () => {
    const src = await read("packages/gateway/src/egress/share-egress.ts");
    expect(src.split('hitlStatus: "approved"')).toHaveLength(2);
    expect(src).toMatch(/case "share\.http\.send":\s*return \{[^}]*hitlStatus: "approved"/);
  });
});

describe("I4 — the fourth status is reserved (Phase 10 SA1)", () => {
  test("the gate, the audit sink and the ledger name exactly four statuses", async () => {
    const four = /"approved"\s*\|\s*"rejected"\s*\|\s*"not_required"\s*\|\s*"standing_approved"/;
    // The gate's type lives in the executor's split module; the facade re-exports it.
    expect(await read("packages/gateway/src/engine/executor/gate-result.ts")).toMatch(
      new RegExp(`type HitlStatus = ${four.source}`),
    );
    expect(await read("packages/gateway/src/engine/executor.ts")).toMatch(
      /import \{ gateResultOf, type HitlStatus \} from "\.\/executor\/gate-result\.ts";/,
    );
    expect(await read("packages/gateway/src/engine/types.ts")).toMatch(four);
    expect(await read("packages/gateway/src/egress/egress-record.ts")).toMatch(
      /"approved"\s*\|\s*"not_required"\s*\|\s*"rejected"\s*\|\s*"standing_approved"/,
    );
  });

  test("only the migration DDL (V87) and the status maps mention standing_approved as a value", async () => {
    // I55 (SA3): the executor's `standingApproval`, from `standingRuleStep`'s match, is the ONLY
    // production path that CONSTRUCTS the outcome or writes the row. The same pin lives in
    // `engine/approval-outcome.test.ts` for the outcome kind.
    const offenders: string[] = [];
    const root = resolve(REPO_ROOT, "packages", "gateway", "src");
    for (const f of await readdir(root, { recursive: true })) {
      const rel = f.replaceAll("\\", "/");
      if (!rel.endsWith(".ts") || rel.endsWith(".test.ts")) continue;
      const src = await readFile(resolve(root, f), "utf8");
      if (/(?:kind|hitlStatus):\s*"standing_approved"\s*[,}]/.test(src)) offenders.push(rel);
    }
    expect(offenders).toEqual(["engine/executor.ts"]);
  });
});

describe("I4 — an unanswered prompt is a recorded refusal, never a person's answer (OR-P2-NOTTY)", () => {
  test("the consent channel's timeout rejects through the executor's reason-recording arm, with no answerSource", async () => {
    const consent = await read("packages/gateway/src/ipc/consent.ts");
    // The timer settles a request by REJECTING with the no-answer reason; it never resolves an
    // answer, so no `answerSource` can be recorded for a prompt nobody answered.
    expect(consent).toContain("NO_ANSWER_REASON");
    expect(consent).toMatch(/setTimeout\(\(\) => \{[\s\S]*?reject\(/);
    expect(consent).not.toMatch(/setTimeout\(\(\) => \{[\s\S]{0,400}?resolve\(/);
    const exec = await read("packages/gateway/src/engine/executor.ts");
    expect(exec).toContain("record.hitlRejectReason = e.hitlAuditReason");
  });

  test("the owner-prompt bound is one constant the brokers share, and `no_answer` is audited apart from `denied_by_owner`", async () => {
    const bound = await read("packages/gateway/src/util/owner-prompt-timeout.ts");
    expect(bound).toContain("OWNER_PROMPT_TIMEOUT_MS = 120_000");
    const assemble = await read("packages/gateway/src/platform/assemble.ts");
    expect(assemble).toContain("execConsent.requestVerdict(input, OWNER_PROMPT_TIMEOUT_MS)");
    const computerUse = await read("packages/gateway/src/platform/assemble/computer-use-boot.ts");
    expect(computerUse).toContain("const ttlMs = OWNER_PROMPT_TIMEOUT_MS;");
    // Assert the CALL that records it, not the bare string: a type member or a comment naming
    // "no_answer" would satisfy a plain `toContain`.
    expect(await read("packages/gateway/src/exec/exec-gate.ts")).toMatch(
      /audit\(deps, "rejected", "no_answer", /,
    );
    expect(await read("packages/gateway/src/computer-use/cu-gate.ts")).toMatch(
      /return answer === "no_answer" \? "no_answer" : "denied_by_owner";/,
    );
    expect(await read("packages/gateway/src/toolgen/toolgen-gate.ts")).toMatch(
      /audit\(deps, "rejected", silent \? "no_answer" : "denied_by_owner", /,
    );
    expect(await read("packages/gateway/src/toolgen/toolgen-save-gate.ts")).toMatch(
      /audit\(deps, toolId, "no_answer", /,
    );
    // The production bindings take the verdict API, so a timeout cannot collapse to `false`.
    const toolgen = await read("packages/gateway/src/platform/assemble/toolgen-boot.ts");
    expect(toolgen).toContain("toolgenConsent.requestVerdict(input, ttlMs)");
    expect(toolgen).toContain("toolgenSaveConsent.requestVerdict(input, ttlMs)");
  });
});
