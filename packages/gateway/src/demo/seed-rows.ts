/** The rows of the demo: its people, items, commits and deployments, each through the write call a real sync uses. */

import type { Database } from "bun:sqlite";
import { loadNimbusServiceConfigsFromConfigDir } from "../config/nimbus-toml.ts";
import { annotateDeployment } from "../deployment/annotate.ts";
import { graphAnnotatedDeployment } from "../deployment/graph-annotated.ts";
import type { ResolveServiceId } from "../graph/graph-populator.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { buildServiceIdentityResolver } from "../metrics/service-identity.ts";
import { NIMBUS_PERSON_NAMESPACE_UUID, uuidV5 } from "../people/person-id.ts";
import { insertPerson } from "../people/person-store.ts";
import type { At, DemoCommit, DemoDeployment, DemoItem, DemoPerson } from "./corpus/types.ts";
import { MINUTE } from "./corpus/types.ts";

export function personIdFor(person: DemoPerson): string {
  return uuidV5(`email:${person.email.toLowerCase()}`, NIMBUS_PERSON_NAMESPACE_UUID);
}

export function findPerson(people: readonly DemoPerson[], key: string): DemoPerson {
  const p = people.find((x) => x.key === key);
  if (p === undefined) {
    throw new Error(`demo seed: unknown person key "${key}"`);
  }
  return p;
}

export function insertPeople(db: Database, people: readonly DemoPerson[]): void {
  for (const p of people) {
    insertPerson(db, {
      id: personIdFor(p),
      displayName: p.displayName,
      canonicalEmail: p.email.toLowerCase(),
      githubLogin: p.githubLogin,
      gitlabLogin: null,
      slackHandle: p.slackHandle,
      linearMemberId: null,
      jiraAccountId: null,
      notionUserId: null,
      linked: true,
      metadata: {},
    });
  }
}

/** Which service an item belongs to, by the bindings the demo's own `nimbus.toml` holds. */
export function serviceResolver(configDir: string): ResolveServiceId {
  return buildServiceIdentityResolver(loadNimbusServiceConfigsFromConfigDir(configDir));
}

export function writeItems(
  db: Database,
  people: readonly DemoPerson[],
  items: readonly DemoItem[],
  at: At,
  syncedAt: number,
  resolveServiceId: ResolveServiceId,
): void {
  for (const i of items) {
    upsertIndexedItem(
      db,
      {
        service: i.service,
        type: i.type,
        externalId: i.externalId,
        title: i.title,
        body: i.body,
        modifiedAt: at(i.offsetMs),
        syncedAt,
        authorId: i.authorKey === undefined ? null : personIdFor(findPerson(people, i.authorKey)),
        url: i.url ?? null,
        metadata: i.metadata?.(at) ?? {},
      },
      resolveServiceId,
    );
  }
}

export function writeCommitItems(
  db: Database,
  people: readonly DemoPerson[],
  commits: readonly DemoCommit[],
  repoRoot: string,
  at: At,
  syncedAt: number,
): void {
  for (const c of commits) {
    upsertIndexedItem(db, {
      service: "filesystem",
      type: "git_commit",
      externalId: `${c.sha}_r1`,
      title: c.subject,
      bodyPreview: c.sha,
      modifiedAt: at(c.offsetMs),
      syncedAt,
      authorId: personIdFor(findPerson(people, c.authorKey)),
      metadata: { repoRoot, sha: c.sha, subject: c.subject },
    });
  }
}

export function writeDeployments(
  db: Database,
  deployments: readonly DemoDeployment[],
  at: At,
  nowMs: number,
  resolveServiceId: ResolveServiceId,
): void {
  for (const d of deployments) {
    const { external_id } = annotateDeployment(
      db,
      {
        service: d.serviceId,
        provider: "github-actions",
        environment: "prod",
        sha: d.sha,
        ref: "main",
        status: d.status,
        started_at_ms: at(d.offsetMs),
        finished_at_ms: at(d.offsetMs) + 3 * MINUTE,
        run_id: d.runId,
      },
      nowMs,
    );
    graphAnnotatedDeployment(db, `deployment:${external_id}`, resolveServiceId);
  }
}
