import type { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadNimbusServiceConfigsFromConfigDir } from "../config/nimbus-toml.ts";
import { PAGERDUTY_INCIDENT_META_VERSION } from "../connectors/pagerduty-attribution.ts";
import { buildPrMetadata } from "../connectors/pr-meta.ts";
import { annotateDeployment } from "../deployment/annotate.ts";
import { graphAnnotatedDeployment } from "../deployment/graph-annotated.ts";
import type { ResolveServiceId } from "../graph/graph-populator.ts";
import {
  upsertGraphEntity,
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "../graph/relationship-graph.ts";
import { assembleOne } from "../incident/assemble.ts";
import { itemPrimaryKey } from "../index/item-key.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { buildServiceIdentityResolver } from "../metrics/service-identity.ts";
import { fileExternalId } from "../ownership/ownership-pass.ts";
import { NIMBUS_PERSON_NAMESPACE_UUID, uuidV5 } from "../people/person-id.ts";
import { recordPrChangedFiles } from "../prfiles/pr-changed-file-store.ts";
import { upsertBlameLines } from "../security/blame-store.ts";
import {
  DEBT_DEPLOY_AFTER_MERGE_MS,
  DEBT_INCIDENT_AFTER_DEPLOY_MS,
  DEBT_STORIES,
  type DebtEpisode,
  type DebtStory,
  debtSha,
  episodeOfLine,
} from "./corpus/acme-debt.ts";
import type { At, DemoCorpus, DemoPerson } from "./corpus/types.ts";
import { DAY, MINUTE } from "./corpus/types.ts";
import {
  type ReplayCommit,
  type ReplayFile,
  type SpawnFn,
  writeGitHistory,
} from "./seed-debt-git.ts";

/**
 * Gives `incident.debt` something to list on the demo (the storyline is in `corpus/acme-debt.ts`). Runs LAST in
 * `seedDemoCorpus`: the ownership pass clears a root's `tracks_remote` edge when it reads no remote, so the edge
 * written here must come after it.
 *
 * Writes through the stores the rest of the seed uses, and assembles each incident's record with the engine's
 * own `assembleOne`, so the record's change lane names its pull request the way a live Gateway's would.
 */

const REPO = "acme/payments";
const SERVICE_ID = "payment-service";
const PAGERDUTY_SERVICE_ID = "PPAYDEMO";

export type DebtSeedResult = {
  /** Items written directly: commits, pull requests and incidents. */
  readonly items: number;
  readonly deployments: number;
  readonly blameLines: number;
  /** Whether the workspace is now a git repository (false when git is missing or failed). */
  readonly gitHistory: boolean;
};

export function personOf(people: readonly DemoPerson[], key: string): DemoPerson {
  const p = people.find((x) => x.key === key);
  if (p === undefined) throw new Error(`demo seed: unknown person key "${key}"`);
  return p;
}

function personIdOf(p: DemoPerson): string {
  return uuidV5(`email:${p.email.toLowerCase()}`, NIMBUS_PERSON_NAMESPACE_UUID);
}

function writeEpisode(
  db: Database,
  people: readonly DemoPerson[],
  repoRoot: string,
  ep: DebtEpisode,
  at: At,
  nowMs: number,
  resolveServiceId: ResolveServiceId,
): void {
  const author = personOf(people, ep.authorKey);
  const sha = debtSha(ep.pr);
  const mergedAt = at(ep.offsetMs);
  upsertIndexedItem(db, {
    service: "filesystem",
    type: "git_commit",
    externalId: `${sha}_r1`,
    title: ep.subject,
    bodyPreview: sha,
    modifiedAt: mergedAt,
    syncedAt: nowMs,
    authorId: personIdOf(author),
    metadata: { repoRoot, sha, subject: ep.subject },
  });
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: `${REPO}#${String(ep.pr)}`,
    title: ep.subject,
    body: `${ep.subject}.`,
    modifiedAt: mergedAt,
    syncedAt: nowMs,
    authorId: personIdOf(author),
    url: `https://github.example/${REPO}/pull/${String(ep.pr)}`,
    metadata: buildPrMetadata(
      {
        draft: false,
        merge_commit_sha: sha,
        additions: 14,
        deletions: 2,
        changed_files: 1,
        labels: [],
      },
      {
        state: "merged",
        stateRaw: "closed",
        openedAtMs: mergedAt - DAY,
        mergedAtMs: mergedAt,
        repo: REPO,
        number: ep.pr,
      },
    ),
  });
  const deployAt = mergedAt + DEBT_DEPLOY_AFTER_MERGE_MS;
  const { external_id } = annotateDeployment(
    db,
    {
      service: SERVICE_ID,
      provider: "github-actions",
      environment: "prod",
      sha,
      ref: "main",
      status: "success",
      started_at_ms: deployAt,
      finished_at_ms: deployAt + 3 * MINUTE,
      run_id: `9${String(ep.pr)}`,
    },
    nowMs,
  );
  graphAnnotatedDeployment(db, `deployment:${external_id}`, resolveServiceId);
  const openedAt = deployAt + DEBT_INCIDENT_AFTER_DEPLOY_MS;
  const resolver = personOf(people, ep.resolverKey);
  upsertIndexedItem(
    db,
    {
      service: "pagerduty",
      type: "incident",
      externalId: ep.incidentId,
      title: ep.incidentTitle,
      body: "resolved",
      modifiedAt: openedAt,
      syncedAt: nowMs,
      authorId: null,
      url: null,
      metadata: {
        incidentId: ep.incidentId,
        status: "resolved",
        severity: "P2",
        urgency: "high",
        opened_at_ms: openedAt,
        pagerduty_service_id: PAGERDUTY_SERVICE_ID,
        assignee_emails: [resolver.email.toLowerCase()],
        resolved_by_email: resolver.email.toLowerCase(),
        resolved_at_ms: openedAt + ep.resolveAfterMs,
        unattributed_actors: [],
        meta_v: PAGERDUTY_INCIDENT_META_VERSION,
      },
    },
    resolveServiceId,
  );
}

function writeStoryFiles(
  db: Database,
  people: readonly DemoPerson[],
  repoRoot: string,
  story: DebtStory,
  at: At,
  nowMs: number,
): number {
  const abs = join(repoRoot, ...story.path.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${story.lines.join("\n")}\n`);
  for (const ep of story.episodes) {
    recordPrChangedFiles(db, {
      itemId: itemPrimaryKey("github", `${REPO}#${String(ep.pr)}`),
      repoFull: REPO,
      files: [{ path: story.path, status: "modified", counterpartPath: null }],
      apiFileCount: 1,
      truncated: false,
      nowMs,
    });
  }
  const rows = story.lines.map((_, i) => {
    const ep = episodeOfLine(story, i + 1);
    const author = personOf(people, ep.authorKey);
    return {
      lineNo: i + 1,
      commitSha: debtSha(ep.pr),
      authorName: author.displayName,
      authorEmail: author.email.toLowerCase(),
      authorTimeMs: at(ep.offsetMs),
    };
  });
  upsertBlameLines(db, repoRoot, story.path, rows);
  return rows.length;
}

/** `workspace --tracks_remote--> repo`, and each story file with the symbols it defines. */
function writeGraph(db: Database, repoRoot: string): void {
  const ws = upsertGraphEntityNamespaced(db, {
    type: "workspace",
    externalId: `filesystem:${repoRoot}`,
    label: repoRoot,
    service: "filesystem",
    writer: "symbols",
    metadata: {},
  });
  const repoId = upsertGraphEntityNamespaced(db, {
    type: "repo",
    externalId: `github:${REPO}`,
    label: `github:${REPO}`,
    service: "github",
    writer: "ownership",
    metadata: {},
  });
  upsertGraphRelation(db, ws, repoId, "tracks_remote", 0);
  for (const story of DEBT_STORIES) {
    const fid = upsertGraphEntityNamespaced(db, {
      type: "source_file",
      externalId: fileExternalId(repoRoot, story.path),
      label: story.path,
      service: "filesystem",
      writer: "symbols",
      metadata: {},
    });
    for (const name of story.symbols) {
      const sid = upsertGraphEntity(db, {
        type: "symbol",
        externalId: `sym:${repoRoot}:${story.path}:${name}`,
        label: `${name} \u2014 ${story.path}`,
        service: "filesystem",
        metadata: { file: story.path, name, repoRoot },
      });
      upsertGraphRelation(db, sid, fid, "defined_in", 0);
    }
  }
}

function replayInputs(
  corpus: DemoCorpus,
  at: At,
): { commits: ReplayCommit[]; files: ReplayFile[] } {
  const commits: ReplayCommit[] = corpus.commits.map((c) => {
    const p = personOf(corpus.people, c.authorKey);
    return {
      id: c.sha,
      subject: c.subject,
      authorName: p.displayName,
      authorEmail: p.email.toLowerCase(),
      timeMs: at(c.offsetMs),
    };
  });
  const files: ReplayFile[] = corpus.files.map((f) => ({
    path: f.path,
    lines: f.lines,
    blame: f.blame,
  }));
  for (const story of DEBT_STORIES) {
    for (const ep of story.episodes) {
      const p = personOf(corpus.people, ep.authorKey);
      commits.push({
        id: debtSha(ep.pr),
        subject: ep.subject,
        authorName: p.displayName,
        authorEmail: p.email.toLowerCase(),
        timeMs: at(ep.offsetMs),
      });
    }
    files.push({
      path: story.path,
      lines: story.lines,
      blame: story.lines.map((_, i) => debtSha(episodeOfLine(story, i + 1).pr)),
    });
  }
  return { commits, files };
}

export async function seedDemoDebt(
  db: Database,
  corpus: DemoCorpus,
  repoRoot: string,
  opts: { readonly configDir: string; readonly nowMs: number; readonly spawn?: SpawnFn },
): Promise<DebtSeedResult> {
  const at: At = (offsetMs) => opts.nowMs + offsetMs;
  const configs = loadNimbusServiceConfigsFromConfigDir(opts.configDir);
  const resolver = buildServiceIdentityResolver(configs);
  let blameLines = 0;
  let episodes = 0;
  for (const story of DEBT_STORIES) {
    for (const ep of story.episodes) {
      writeEpisode(db, corpus.people, repoRoot, ep, at, opts.nowMs, resolver);
      episodes += 1;
    }
    blameLines += writeStoryFiles(db, corpus.people, repoRoot, story, at, opts.nowMs);
  }
  writeGraph(db, repoRoot);

  // The engine's own assembly; the seed test pins that each record's change lane names its pull request.
  for (const story of DEBT_STORIES) {
    for (const ep of story.episodes) {
      await assembleOne(
        { db, loadServiceConfigs: () => configs },
        itemPrimaryKey("pagerduty", ep.incidentId),
        opts.nowMs,
      );
    }
  }

  const { commits, files } = replayInputs(corpus, at);
  const gitHistory = await writeGitHistory(
    repoRoot,
    commits,
    files,
    `https://github.example/${REPO}.git`,
    opts.spawn,
  );
  return {
    items: episodes * 3,
    deployments: episodes,
    blameLines,
    gitHistory,
  };
}
