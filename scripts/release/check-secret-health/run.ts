/** One run: probe the tokens, read the certificates, add the other rows, publish the report. */

import type { GitHubApi } from "../gh-api.ts";
import { closeHealthIssue, openOrUpdateHealthIssue } from "../open-health-issue.ts";
import { type CertDecoder, evaluateCertExpiry } from "./cert-expiry.ts";
import {
  classifyPatProbe,
  describePatOutcome,
  type PatStatus,
  type PatStrategy,
} from "./pat-probe.ts";
import { annotationsFor, type HealthRow, summarize } from "./report.ts";

export async function runSecretHealth(deps: {
  api: GitHubApi;
  now: Date;
  thresholdDays: number;
  pats: readonly { env: string; token: string | undefined; strategy: PatStrategy }[];
  certs: readonly {
    name: string;
    secretEnv: string;
    passwordEnv: string;
    present: boolean;
    decode: CertDecoder;
  }[];
  /** Pre-classified rows (e.g. the App-mint health probe) merged in alongside the PAT/cert rows. */
  extraRows?: readonly HealthRow[];
}): Promise<{ hardFailure: boolean }> {
  const rows: HealthRow[] = [...(deps.extraRows ?? [])];
  for (const p of deps.pats) {
    if (!p.token) {
      rows.push({ name: p.env, kind: "pat", status: "not-configured", detail: "unset" });
      continue;
    }
    try {
      const probe = await deps.api.probeToken(p.token);
      let status: PatStatus;
      if (p.strategy.kind === "repo-write" && probe.status === 200) {
        // Authenticate each repo-permission call with the PAT under test — NOT the runner's
        // github.token (which is contents:read here and would falsely report push:false). (plan-review #1)
        // Authz is required on ALL target repos (T4); a repo whose perms lookup errors makes
        // the whole result inconclusive rather than a false "insufficient" (T6).
        let push: boolean | undefined = true;
        for (const repo of p.strategy.targetRepos) {
          const perms = await deps.api.getRepoPermissions(repo, p.token);
          if (!("push" in perms)) {
            push = undefined;
            break;
          }
          if (perms.push !== true) push = false;
        }
        status =
          push === undefined
            ? "indeterminate"
            : classifyPatProbe(p.strategy, { status: probe.status, scopes: probe.scopes, push });
      } else {
        status = classifyPatProbe(p.strategy, { status: probe.status, scopes: probe.scopes });
      }
      rows.push({
        name: p.env,
        kind: "pat",
        status,
        detail: describePatOutcome(status, p.strategy),
      });
    } catch {
      rows.push({ name: p.env, kind: "pat", status: "indeterminate", detail: "probe error" });
    }
  }
  for (const c of deps.certs) {
    if (!c.present) {
      rows.push({ name: c.name, kind: "cert", status: "not-configured", detail: "unset" });
      continue;
    }
    let notAfter: Date | null = null;
    try {
      notAfter = await c.decode(c.secretEnv, c.passwordEnv);
    } catch {
      notAfter = null;
    }
    const status = evaluateCertExpiry(notAfter, deps.now, deps.thresholdDays);
    rows.push({
      name: c.name,
      kind: "cert",
      status,
      detail: notAfter
        ? `${Math.round((notAfter.getTime() - deps.now.getTime()) / 86_400_000)}d`
        : "undecodable",
    });
  }
  const s = summarize(rows);
  if (s.hasHardFailure || s.hasWarning) {
    await openOrUpdateHealthIssue(deps.api, {
      key: "secret-health",
      title: "🔑 Release secret-health alert",
      body: s.table,
      state: s.state,
    });
  } else {
    await closeHealthIssue(
      deps.api,
      "secret-health",
      "✅ All release credentials healthy — closing.",
    );
  }
  const summaryPath = process.env["GITHUB_STEP_SUMMARY"];
  if (summaryPath) await Bun.write(summaryPath, `# Secret health\n\n${s.table}\n`);
  // Annotations before the table: on the run page they surface at the top of
  // the job, separated by level, so "expiring" and "dead" are distinguishable
  // without opening the issue at all.
  for (const line of annotationsFor(rows)) console.log(line);
  console.log(s.table);
  return { hardFailure: s.hasHardFailure };
}
