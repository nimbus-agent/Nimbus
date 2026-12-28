/** The steps that read GitHub for one listed repository. Each stores its rows, or throws a gap. */
import { SLSA_PROVENANCE_V1, verifyAttestation } from "../sigstore/verify-attestation.ts";
import { inOrder } from "../util/in-order.ts";
import { isRecord } from "../util/json-object.ts";
import {
  BUNDLE_MAX_BYTES,
  GITHUB_API,
  parseJson,
  type Reply,
  SBOM_MAX_BYTES,
  SBOM_TIMEOUT_MS,
  type SupplyChainClient,
} from "./fetch.ts";
import { GAPS, StepGap } from "./gaps.ts";
import { field, type Json, listed, objects, text } from "./json-read.ts";
import { parsePackageUrl, withVersion } from "./package-url.ts";
import type { SupplyChainStore } from "./store.ts";
import type {
  Component,
  DependencyChange,
  FileProvenance,
  ReleaseFile,
  RepoState,
} from "./types.ts";

const CHANGE_PAGES_MAX = 10;
const PACKAGES_MAX = 5_000;
const FILES_MAX = 30;
const ATTESTATIONS_MAX = 10;
const REPORT_TRIES = 7;
const REPORT_WAIT_MS = 10_000;
const SHA256 = /^sha256:([0-9a-f]{64})$/i;
const REPORT_ID = /\/fetch-report\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

export interface StepDeps {
  readonly client: SupplyChainClient;
  readonly store: SupplyChainStore;
  readonly now: () => number;
  /** Ends early, by throwing, when the run is stopped. */
  readonly wait: (ms: number) => Promise<void>;
}

/** What the step could not cover although it worked. */
export type Partly = string | undefined;

/** `owner/name` is checked by the config reader, so it needs no encoding. */
const under = (repo: string, rest: string): string => `/repos/${repo}${rest}`;

/** The reply's JSON, or a gap: `refused` for what 403 and 404 mean here. */
function okJson(reply: Reply, refused: string): unknown {
  if (reply.status === 403 || reply.status === 404) throw new StepGap(refused);
  if (reply.status !== 200) throw new StepGap(GAPS.status("GitHub", reply.status));
  return parseJson(reply.body, "GitHub");
}

export interface Release {
  readonly tag: string;
  readonly defaultBranch: string;
  readonly assets: readonly Json[];
}

/** The latest published release (GitHub leaves drafts and prereleases out), or undefined. */
export async function readRelease(
  { client, store }: StepDeps,
  repo: string,
): Promise<Release | undefined> {
  const about = okJson(await client.github(under(repo, "")), GAPS.noRepository);
  const defaultBranch = text(field(about, "default_branch"));
  if (defaultBranch === null) throw new StepGap(GAPS.noDefaultBranch);
  const reply = await client.github(under(repo, "/releases/latest"));
  if (reply.status === 404) {
    store.saveRelease(repo, null);
    return undefined;
  }
  const release = okJson(reply, GAPS.noRepository);
  const tag = text(field(release, "tag_name"));
  if (tag === null) throw new StepGap(GAPS.unreadable("GitHub"));
  store.saveRelease(repo, tag);
  return { tag, defaultBranch, assets: objects(field(release, "assets")) };
}

const SCOPES = ["runtime", "development"] as const;

function changeOf(entry: Json): DependencyChange | undefined {
  const change = entry["change_type"];
  const name = text(entry["name"]);
  const purl = text(entry["package_url"]);
  const version = text(entry["version"]);
  if ((change !== "added" && change !== "removed") || name === null) return undefined;
  return {
    change,
    name,
    manifest: text(entry["manifest"]) ?? "",
    ecosystem: text(entry["ecosystem"]) ?? "",
    purl: purl === null ? null : withVersion(purl, version),
    version,
    license: text(entry["license"]),
    sourceRepository: text(entry["source_repository_url"]),
    scope: SCOPES.find((s) => s === entry["scope"]) ?? "unknown",
    advisories: objects(entry["vulnerabilities"]).flatMap((v) => {
      const id = text(v["advisory_ghsa_id"]);
      return id === null ? [] : [{ id, severity: text(v["severity"]) ?? "unknown" }];
    }),
  };
}

/** The path below the repository, which a `Link` header can name by its id instead of its name. */
const endpointOf = (url: URL): string =>
  url.pathname.replace(/^\/(?:repos\/[^/]+\/[^/]+|repositories\/\d+)(?=\/)/, "");

const NEXT_RELATION = /^\s*;\s*rel="next"/;

/**
 * The address of the first `<address>; rel="next"` in a `Link` header. The header is split at each `>`,
 * and an address begins after the first `<` of its part, so a header full of `<` is still read once.
 */
export function nextLinkAddress(link: string): string | undefined {
  const parts = link.split(">");
  for (let i = 0; i + 1 < parts.length; i += 1) {
    const part = parts[i] ?? "";
    const open = part.indexOf("<");
    if (open === -1 || open === part.length - 1) continue;
    if (NEXT_RELATION.test(parts[i + 1] ?? "")) return part.slice(open + 1);
  }
  return undefined;
}

/** The next page's path on the same API and the same endpoint, from a `Link` header. */
function nextPage(link: string | null, path: string): string | undefined {
  const address = nextLinkAddress(link ?? "");
  const next = address === undefined ? null : URL.parse(address);
  const here = new URL(`${GITHUB_API}${path}`);
  if (next?.origin !== here.origin || endpointOf(next) !== endpointOf(here)) return undefined;
  return `${here.pathname}${next.search}`;
}

interface ChangeList {
  readonly changes: DependencyChange[];
  readonly cut: boolean;
}

async function changePages(
  client: SupplyChainClient,
  path: string,
  pagesLeft: number,
): Promise<ChangeList> {
  if (pagesLeft === 0) return { changes: [], cut: true };
  const reply = await client.github(path);
  if (reply.status === 400 || reply.status === 422) throw new StepGap(GAPS.notComparable);
  const entries = okJson(reply, GAPS.changesRefused);
  if (!Array.isArray(entries)) throw new StepGap(GAPS.unreadable("GitHub"));
  const changes = objects(entries).flatMap((e) => changeOf(e) ?? []);
  const link = reply.headers.get("link");
  const next = nextPage(link, path);
  if (next === undefined) return { changes, cut: link?.includes('rel="next"') === true };
  const rest = await changePages(client, next, pagesLeft - 1);
  return { changes: [...changes, ...rest.changes], cut: rest.cut };
}

/** What changed between the release and the default branch. */
export async function readChanges(
  { client, store }: StepDeps,
  repo: string,
  { tag, defaultBranch }: Release,
): Promise<Partly> {
  if (`${tag}${defaultBranch}`.includes("..")) throw new StepGap(GAPS.notComparable);
  const range = `${encodeURIComponent(tag)}...${encodeURIComponent(defaultBranch)}`;
  const first = under(repo, `/dependency-graph/compare/${range}`);
  const { changes, cut } = await changePages(client, first, CHANGE_PAGES_MAX);
  store.saveChanges(repo, tag, changes);
  return cut ? GAPS.changesCut : undefined;
}

function componentOf(entry: Json, repo: string): Component | undefined {
  const name = text(entry["name"]);
  if (name === null) return undefined;
  const reference = objects(entry["externalRefs"]).find((r) => r["referenceType"] === "purl");
  const purl = text(reference?.["referenceLocator"]);
  const parsed = purl === null ? undefined : parsePackageUrl(purl);
  // The repository itself is the first package of its own list.
  if (parsed?.type === "github" && parsed.name.toLowerCase() === repo) return undefined;
  return {
    name: parsed?.name ?? name,
    purl,
    ecosystem: parsed?.type ?? null,
    version: text(entry["versionInfo"]),
    licenseConcluded: text(entry["licenseConcluded"]),
    licenseDeclared: text(entry["licenseDeclared"]),
  };
}

/** The report's bytes, or undefined while GitHub is still writing it. */
async function reportBody(
  { client, store }: StepDeps,
  repo: string,
  id: string,
): Promise<Uint8Array | undefined> {
  const limits = { maxBytes: SBOM_MAX_BYTES, timeoutMs: SBOM_TIMEOUT_MS };
  const path = under(repo, `/dependency-graph/sbom/fetch-report/${id}`);
  const reply = await client.github(path, limits);
  if (reply.status === 202) return undefined;
  // Any other answer uses this report up: the next run asks for a new one.
  store.saveReportId(repo, null);
  if (reply.status === 200) return reply.body;
  const location = reply.headers.get("location");
  if (reply.status === 302 && location !== null) return client.githubBlob(location, limits);
  if (reply.status === 403) throw new StepGap(GAPS.packagesRefused);
  throw new StepGap(GAPS.status("GitHub", reply.status));
}

/** GitHub was seen to need about ten seconds; one that takes longer is read on the next run. */
async function writtenReport(
  deps: StepDeps,
  repo: string,
  id: string,
  tries: number,
): Promise<Uint8Array | undefined> {
  const body = await reportBody(deps, repo, id);
  if (body !== undefined || tries <= 1) return body;
  await deps.wait(REPORT_WAIT_MS);
  return writtenReport(deps, repo, id, tries - 1);
}

async function newReportId({ client, store }: StepDeps, repo: string): Promise<string> {
  const reply = await client.github(under(repo, "/dependency-graph/sbom/generate-report"));
  if (reply.status === 403 || reply.status === 404) throw new StepGap(GAPS.packagesRefused);
  if (reply.status !== 201 && reply.status !== 200) {
    throw new StepGap(GAPS.status("GitHub", reply.status));
  }
  const address = text(field(parseJson(reply.body, "GitHub"), "sbom_url"));
  const id = REPORT_ID.exec(address ?? "")?.[1];
  if (id === undefined) throw new StepGap(GAPS.unreadable("GitHub"));
  store.saveReportId(repo, id);
  return id;
}

/** Every package GitHub finds on the default branch, with its licences. */
export async function readPackages(deps: StepDeps, state: RepoState): Promise<Partly> {
  const { repo } = state;
  const id = state.sbomReportId ?? (await newReportId(deps, repo));
  const body = await writtenReport(deps, repo, id, REPORT_TRIES);
  if (body === undefined) throw new StepGap(GAPS.packagesPending);
  const report = parseJson(body, "GitHub");
  const packages = field(report, "packages") ?? field(report, "sbom", "packages");
  if (!Array.isArray(packages)) throw new StepGap(GAPS.unreadable("GitHub"));
  const components = objects(packages).flatMap((p) => componentOf(p, repo) ?? []);
  deps.store.saveComponents(repo, components.slice(0, PACKAGES_MAX));
  const left = components.length - PACKAGES_MAX;
  return left > 0 ? GAPS.packagesCut(left) : undefined;
}

const NO_PROVENANCE: FileProvenance = {
  state: "none",
  reason: null,
  instance: null,
  logged: false,
  commit: null,
  workflow: null,
  level: null,
};

async function bundleOf(client: SupplyChainClient, entry: Json): Promise<Uint8Array> {
  const { bundle, bundle_url: address } = entry;
  if (isRecord(bundle)) return new TextEncoder().encode(JSON.stringify(bundle));
  if (typeof address === "string") return client.githubBundle(address);
  throw new StepGap(GAPS.unreadable("GitHub"));
}

function judged(bundleBytes: Uint8Array, repo: string, hex: string): FileProvenance {
  const result = verifyAttestation({
    bundleBytes,
    maxBundleBytes: BUNDLE_MAX_BYTES,
    subject: { alg: "sha256", hex },
    expectRepository: repo,
    allowedPredicateTypes: [SLSA_PROVENANCE_V1],
  });
  if (result.status === "unverified") {
    return { ...NO_PROVENANCE, state: "unverified", reason: result.reason };
  }
  return {
    state: "verified",
    reason: null,
    instance: result.instance,
    logged: result.logged,
    commit: result.commit ?? null,
    workflow: result.workflow ?? null,
    level: result.hostedRunner ? "SLSA Build L2" : null,
  };
}

const RANK = { none: 0, unverified: 1, verified: 2 } as const;
/** In the public log, then verified, then failed, then nothing. */
const worth = (p: FileProvenance): number => (p.logged ? 3 : RANK[p.state]);

async function provenanceOf(
  { client }: StepDeps,
  repo: string,
  hex: string,
): Promise<{ readonly provenance: FileProvenance; readonly gap?: string }> {
  const query = `?per_page=${String(ATTESTATIONS_MAX)}&predicate_type=${encodeURIComponent(SLSA_PROVENANCE_V1)}`;
  const reply = await client.github(under(repo, `/attestations/sha256:${hex}${query}`));
  if (reply.status === 404) return { provenance: NO_PROVENANCE };
  const stored = listed(field(okJson(reply, GAPS.attestationsRefused), "attestations"), "GitHub");
  let best = NO_PROVENANCE;
  let gap: string | undefined;
  await inOrder(stored.slice(0, ATTESTATIONS_MAX), async (entry) => {
    if (best.logged) return;
    try {
      const next = judged(await bundleOf(client, entry), repo, hex);
      if (worth(next) > worth(best)) best = next;
    } catch (e) {
      if (!(e instanceof StepGap)) throw e;
      gap = e.gap;
    }
  });
  // An attestation that was not fetched could have been the good one; a verified one needs no other.
  return best.state === "verified" || gap === undefined
    ? { provenance: best }
    : { provenance: best, gap };
}

/** Who built each file of the release. */
export async function readFiles(deps: StepDeps, repo: string, release: Release): Promise<Partly> {
  const files = release.assets.flatMap((asset) => {
    const name = text(asset["name"]);
    const sha256 = SHA256.exec(String(asset["digest"]))?.[1]?.toLowerCase();
    return name === null || sha256 === undefined ? [] : [{ name, sha256 }];
  });
  const checked: ReleaseFile[] = [];
  const unread: string[] = [];
  await inOrder(files.slice(0, FILES_MAX), async (file) => {
    const { provenance, gap } = await provenanceOf(deps, repo, file.sha256);
    if (gap === undefined) checked.push({ ...file, ...provenance });
    else unread.push(gap);
  });
  // Nothing could be checked: the step failed, and what it stored for this release before stays.
  if (checked.length === 0 && unread[0] !== undefined) throw new StepGap(unread[0]);
  deps.store.saveArtifacts(repo, release.tag, checked, deps.now());
  const left = files.length - FILES_MAX;
  const without = release.assets.length - files.length;
  const notes = [
    ...(left > 0 ? [GAPS.filesCut(left)] : []),
    ...(unread[0] === undefined ? [] : [GAPS.filesUnread(unread.length, unread[0])]),
    ...(without > 0 ? [GAPS.filesWithoutDigest(without)] : []),
  ];
  return notes.length > 0 ? notes.join("; ") : undefined;
}
