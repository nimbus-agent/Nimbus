// Phase 12 slice 8 (W9/W10): the audit-history Markdown: honest labels and bounds, every untrusted string inert.

import { describe, expect, test } from "bun:test";

import { DAY, NOW } from "../__fixtures__/security-seed.ts";
import type { DepsAuditHistory, DepsAuditRepo, DepsAuditVersion } from "../deps-audit-types.ts";
import { renderDepsAuditHistory } from "../render.ts";

const HOSTILE = [
  "x\n## Injected\r\n# Title",
  "\u202E\u2066bidi\u2069\u200B",
  "[a](javascript:alert(1)) ](javascript:x) \\](javascript:y)",
  "`code` ``x``",
  "<script>alert(1)</script> <img src=x onerror=y> &#8238; &lt;",
  "y".repeat(600),
].join(" ");

const PR_URL = "https://github.com/acme/pay/pull/2";

function version(over: Partial<DepsAuditVersion> = {}): DepsAuditVersion {
  return {
    source: "merged_pr",
    version: "4.2.0",
    from: "4.1.0",
    arrivedAtMs: NOW - 20 * DAY,
    departedAtMs: NOW - 10 * DAY,
    ongoing: false,
    noLongerDeclared: false,
    lastSeenAtMs: null,
    spanMs: 10 * DAY,
    manifestPath: "package.json",
    pr: { number: 2, title: "Bump lodash", url: PR_URL },
    incidents: [],
    incidentsKnown: true,
    ...over,
  };
}

function repo(over: Partial<DepsAuditRepo> = {}): DepsAuditRepo {
  return {
    repoUrn: "github:acme/pay",
    root: null,
    owningServices: ["pay"],
    versions: [version()],
    versionsTotal: 1,
    ...over,
  };
}

function history(over: Partial<DepsAuditHistory> = {}): DepsAuditHistory {
  return {
    kind: "deps_audit_history",
    pkg: "lodash",
    service: null,
    readAtMs: NOW,
    repos: [repo()],
    reposTotal: 1,
    mergedScanTruncated: false,
    localTruncated: false,
    gaps: [],
    ...over,
  };
}

describe("renderDepsAuditHistory", () => {
  test("one section per repository, labelled sources, and the bounds; never claims a deploy", () => {
    const md = renderDepsAuditHistory(history());
    expect(md).toContain("# Version history of lodash");
    expect(md).toContain("## github:acme/pay (service: pay)");
    expect(md).toContain(
      `- **4.2.0** (from 4.1.0) · merged PR #2 [Bump lodash](${PR_URL}) · arrived 2026-11-11 · until 2026-11-21 (10 days) · no incident within 7 days`,
    );
    expect(md).toContain("local manifest (package.json, the checked-out branch)");
    const [body, bounds] = md.split("## Bounds");
    expect(body).not.toMatch(/deploy/i);
    expect(bounds).toContain("never how long it was deployed");
    expect(bounds).toContain(
      "Local manifest history is kept for [index] history_retention_days (default 180 days): a version whose arrival is older than that shows as arriving before the kept history",
    );
    expect(bounds).toContain("drops out of this history once its rows are pruned");
    expect(md).not.toContain("## Gaps");
  });

  test("every arrival, departure and incident state has its own words", () => {
    const md = renderDepsAuditHistory(
      history({
        service: "pay",
        repos: [
          repo({
            owningServices: ["a", "b"],
            versions: [
              version({
                arrivedAtMs: null,
                departedAtMs: null,
                spanMs: null,
                incidentsKnown: false,
              }),
              version({ departedAtMs: null, spanMs: null }),
              version({
                source: "local_manifest",
                pr: null,
                manifestPath: "package.json (dependency)",
                departedAtMs: null,
                ongoing: true,
                spanMs: 30 * 60_000,
                incidents: [{ service: "a", title: "down", openedAtMs: NOW - 19 * DAY }],
                incidentsKnown: false,
              }),
              version({
                source: "local_manifest",
                pr: null,
                manifestPath: null,
                arrivedAtMs: null,
                departedAtMs: null,
                spanMs: null,
                incidentsKnown: false,
              }),
              version({
                source: "local_manifest",
                pr: null,
                departedAtMs: null,
                ongoing: false,
                spanMs: null,
                from: null,
              }),
              version({ spanMs: 5 * 3_600_000 }),
            ],
            versionsTotal: 8,
          }),
          repo({
            repoUrn: null,
            root: "/work/scratch",
            owningServices: [],
            versions: [version({ incidentsKnown: false })],
          }),
          repo({
            repoUrn: "github:acme/shop",
            owningServices: [],
            versions: [version({ incidentsKnown: false })],
          }),
        ],
        reposTotal: 23,
      }),
    );
    expect(md).toContain("# Version history of lodash · service pay");
    expect(md).toContain("(services: a, b)");
    expect(md).toContain(
      "merge time not known · no later merged bump indexed · incidents not known",
    );
    expect(md).toContain("still declared at the last sync (under an hour)");
    expect(md).toContain(
      'incidents within 7 days: a "down" opened 2026-11-12 (the list may be incomplete)',
    );
    expect(md).toContain("arrived before the kept local history · end not known");
    expect(md).toContain("(5 hours)");
    expect(md).toContain("2 older versions not shown (at most 50 per repository).");
    expect(md).toContain("## /work/scratch (local root, not linked to a repository)");
    expect(md).toContain("## github:acme/shop (no owning service)");
    expect(md).toContain("incidents not checked (no service owns this repository)");
    expect(md).toContain("20 more repositories not shown (at most 20).");
    const gone = renderDepsAuditHistory(
      history({
        repos: [
          repo({
            versions: [
              version({
                source: "local_manifest",
                pr: null,
                departedAtMs: null,
                spanMs: null,
                noLongerDeclared: true,
              }),
              version({
                source: "local_manifest",
                pr: null,
                departedAtMs: null,
                spanMs: null,
                ongoing: true,
              }),
            ],
          }),
        ],
      }),
    );
    expect(gone).toContain("· its index entry was deleted (end not known) ·");
    expect(gone).toContain("· still declared at the last sync ·");
  });

  test("nothing indexed, one hidden repository, the read flags and the gaps", () => {
    const md = renderDepsAuditHistory(
      history({
        repos: [],
        reposTotal: 1,
        mergedScanTruncated: true,
        localTruncated: true,
        gaps: [
          { code: "history_scan_cap", reason: "scan reason", subject: null, count: null },
          {
            code: "history_window_open",
            reason: "window reason",
            subject: "acme/pay#2",
            count: null,
          },
        ],
      }),
    );
    expect(md).toContain(
      "No merged dependency-bot bump and no local manifest entry of this package is indexed.",
    );
    expect(md).toContain("1 more repository not shown");
    expect(md).toContain("## Gaps");
    expect(md).toContain("- scan reason\n");
    expect(md).toContain("- window reason: acme/pay#2");
    expect(md).toContain("the oldest were not read");
    expect(md).toContain("some were not read");
  });

  test("hostile text in every untrusted field stays inert", () => {
    const hostileVersion = version({
      version: HOSTILE,
      from: HOSTILE,
      manifestPath: HOSTILE,
      pr: { number: 3, title: HOSTILE, url: PR_URL },
      incidents: [{ service: HOSTILE, title: HOSTILE, openedAtMs: NOW }],
    });
    const md = renderDepsAuditHistory(
      history({
        pkg: HOSTILE,
        service: HOSTILE,
        repos: [
          repo({
            repoUrn: HOSTILE,
            owningServices: [HOSTILE],
            versions: [hostileVersion, { ...hostileVersion, pr: null, source: "local_manifest" }],
          }),
          repo({ repoUrn: null, root: HOSTILE }),
          repo({
            versions: [version({ pr: { number: 4, title: HOSTILE, url: "javascript:alert(1)" } })],
          }),
        ],
        reposTotal: 3,
        gaps: [{ code: "history_window_open", reason: "r", subject: HOSTILE, count: null }],
      }),
    );
    const headings = md.split("\n").filter((l) => /^\s{0,3}#/.test(l));
    expect(headings).toHaveLength(6);
    expect(headings.map((h) => h.slice(0, 3))).toEqual(["# V", "## ", "## ", "## ", "## ", "## "]);
    expect(md).not.toContain("\n## Injected");
    const targets = [...md.matchAll(/(?<!\\)\]\(([^)\s]*)\)/g)].map((m) => m[1]);
    // The hostile PR and the default one on the unlinked root; the javascript: url links nothing.
    expect(targets).toEqual([PR_URL, PR_URL]);
    expect(md.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(md).not.toContain("`");
    expect(md).not.toMatch(/(?<!\\)[<&]/);
    expect(md).not.toContain("y".repeat(250));
  });
});
