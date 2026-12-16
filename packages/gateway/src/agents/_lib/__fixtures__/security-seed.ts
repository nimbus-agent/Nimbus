import { Database } from "bun:sqlite";

import {
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "../../../graph/relationship-graph.ts";
import { upsertIndexedItem } from "../../../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import { fileExternalId } from "../../../ownership/ownership-pass.ts";
import type { ServiceView } from "../../../servicecatalog/service-view.ts";

export const NOW = Date.parse("2026-12-01T00:00:00Z");
export const DAY = 86_400_000;
// A link opener the escaping left live: `](` not preceded by a backslash.
export const UNESCAPED_LINK = /(?<!\\)\]\(/;

export function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

export function view(id: string, repos: string[], over: Partial<ServiceView> = {}): ServiceView {
  return {
    id,
    declared: true,
    sources: ["nimbus.toml"],
    repos,
    owners: [],
    system: null,
    lifecycle: null,
    catalogRef: null,
    codeowners: "none",
    notes: [],
    ...over,
  };
}

export type SnykSeed = {
  id: string;
  title?: string;
  severity?: string;
  repo?: string;
  pkg?: string;
  eco?: string | null;
  cve?: string;
  fix?: string;
  exploit?: string;
  ignored?: boolean | null;
  modifiedAt?: number;
};

export function snyk(db: Database, s: SnykSeed): void {
  const metadata: Record<string, unknown> = {
    severity: s.severity ?? "High",
    advisory_ids: [s.cve ?? `CVE-2024-${s.id}`],
    affected_package: s.pkg ?? "lodash",
    remote_repo_url: `https://github.com/${s.repo ?? "acme/pay"}`,
    ...(s.eco === null ? {} : { ecosystem: s.eco ?? "npm" }),
    ...(s.fix === undefined ? {} : { fix_version: s.fix }),
    ...(s.exploit === undefined ? {} : { exploit_maturity: s.exploit }),
    ...(s.ignored === null ? {} : { ignored: s.ignored ?? false }),
  };
  upsertIndexedItem(db, {
    service: "snyk",
    type: "vulnerability",
    externalId: s.id,
    title: s.title ?? `vuln ${s.id}`,
    modifiedAt: s.modifiedAt ?? NOW - 10 * DAY,
    syncedAt: NOW - 10 * DAY,
    metadata,
  });
}

export function semgrep(db: Database, id: string, repo: string, title = "sql injection"): void {
  upsertIndexedItem(db, {
    service: "semgrep",
    type: "finding",
    externalId: id,
    title,
    modifiedAt: NOW - DAY,
    syncedAt: NOW - DAY,
    metadata: {
      severity: "high",
      status: "open",
      repository_url: `https://github.com/${repo}`,
      file_path: "src/db.ts",
      rule_name: "sqli",
      line: 4,
      confidence: "high",
    },
  });
}

export const deps = (views: ServiceView[], projectRepos: Record<string, string> = {}) => ({
  views,
  projectRepos,
  now: NOW,
});

/** A local checkout of `repoUrn` at `root` whose file `relPath` is owned by a person labelled `owner`. */
export function seedCheckout(
  db: Database,
  a: { root: string; repoUrn: string; relPath: string; owner: string; ownerId?: string },
): void {
  const ws = upsertGraphEntityNamespaced(db, {
    type: "workspace",
    externalId: `filesystem:${a.root}`,
    label: a.root,
    service: "filesystem",
    writer: "symbols",
    metadata: {},
  });
  const repo = upsertGraphEntityNamespaced(db, {
    type: "repo",
    externalId: a.repoUrn,
    label: a.repoUrn,
    service: "github",
    writer: "ownership",
    metadata: {},
  });
  upsertGraphRelation(db, ws, repo, "tracks_remote", 0);
  const file = upsertGraphEntityNamespaced(db, {
    type: "source_file",
    externalId: fileExternalId(a.root, a.relPath),
    label: a.relPath,
    service: "filesystem",
    writer: "symbols",
    metadata: {},
  });
  const person = upsertGraphEntityNamespaced(db, {
    type: "person",
    externalId: a.ownerId ?? "p1",
    label: a.owner,
    service: "filesystem",
    writer: "ownership",
    metadata: {},
  });
  upsertGraphRelation(db, person, file, "owns", 0, 0.8);
}

// Built from code points, never typed as literal characters (a source file must not hide a bidi control).
export const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

export const NASTY = `\n## Injected ${cp(0x202e)}](javascript:alert(1))`;

/** Bidi override, isolates and mark, a zero-width joiner and space, and a newline: a hardened string loses all. */
export const HOSTILE_CHARS = [
  cp(0x202e),
  cp(0x2066),
  cp(0x2067),
  cp(0x2068),
  cp(0x2069),
  cp(0x200f),
  cp(0x200d),
  cp(0x200b),
  "\n",
];
export const HOSTILE = `${NASTY}${cp(0x2066, 0x2067, 0x2068, 0x2069, 0x200f, 0x200d, 0x200b)}`;
