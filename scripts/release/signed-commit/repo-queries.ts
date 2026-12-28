/** The queries and the mutation: a branch head, the blobs it holds, and the commit on top of it. */

import { toRepoPath } from "./file-changes.ts";
import { type GraphQLClient, throwOnErrors } from "./graphql-client.ts";
import { isRecord } from "./records.ts";

/** Split `owner/name` into its parts. Throws on anything else. */
export function parseNameWithOwner(nwo: string): { owner: string; name: string } {
  const parts = nwo.split("/");
  const owner = parts[0];
  const name = parts[1];
  if (
    parts.length !== 2 ||
    owner === undefined ||
    owner === "" ||
    name === undefined ||
    name === ""
  )
    throw new Error(`signed-commit: --repo must be "owner/name", got "${nwo}"`);
  return { owner, name };
}

/** Accept `main` or `refs/heads/main`; the API wants the qualified form. */
export function qualifyBranch(branch: string): string {
  return branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
}

// ---------------------------------------------------------------------------
// GraphQL documents
// ---------------------------------------------------------------------------

const DEFAULT_BRANCH_QUERY = `query($owner:String!,$name:String!){
  repository(owner:$owner,name:$name){ defaultBranchRef{ name target{ oid } } }
}`;

const NAMED_BRANCH_QUERY = `query($owner:String!,$name:String!,$qn:String!){
  repository(owner:$owner,name:$name){ ref(qualifiedName:$qn){ name target{ oid } } }
}`;

/**
 * The publish mutation. The `signature` selection is what makes this workflow
 * self-proving — do NOT drop it to "simplify" the document.
 *
 * `Commit.signature` is a nullable `GitSignature` interface; `isValid`, `state`
 * and `wasSignedByGitHub` are declared on the interface itself, so no inline
 * fragment is needed (verified against the live GitHub schema — the concrete
 * types are GpgSignature / SmimeSignature / SshSignature / UnknownSignature).
 * A commit GitHub built and signed answers `{isValid:true,state:VALID,
 * wasSignedByGitHub:true}`; an unsigned commit answers `signature: null`.
 */
export const CREATE_COMMIT_MUTATION = `mutation($input:CreateCommitOnBranchInput!){
  createCommitOnBranch(input:$input){
    commit{ oid url signature{ isValid state wasSignedByGitHub } }
  }
}`;

export interface BlobQuery {
  readonly query: string;
  readonly variables: Record<string, string>;
}

/**
 * Build an aliased query reading one blob oid per path at a fixed commit, so the
 * "did it change?" check costs a single round trip regardless of file count.
 * Paths travel as variables — never interpolated into the document.
 */
export function buildBlobQuery(
  owner: string,
  name: string,
  headOid: string,
  paths: readonly string[],
): BlobQuery {
  const variables: Record<string, string> = { owner, name };
  const declarations = ["$owner:String!", "$name:String!"];
  const fields: string[] = [];
  paths.forEach((path, i) => {
    const key = `e${String(i)}`;
    variables[key] = `${headOid}:${toRepoPath(path)}`;
    declarations.push(`$${key}:String!`);
    fields.push(`b${String(i)}: object(expression:$${key}){ ... on Blob { oid } }`);
  });
  return {
    query: `query(${declarations.join(",")}){repository(owner:$owner,name:$name){${fields.join(" ")}}}`,
    variables,
  };
}

/** Map the aliased blob response back onto the requested paths. */
export function parseBlobQueryResult(
  data: unknown,
  paths: readonly string[],
): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const repository = isRecord(data) ? data["repository"] : undefined;
  paths.forEach((path, i) => {
    const node = isRecord(repository) ? repository[`b${String(i)}`] : undefined;
    const oid = isRecord(node) ? node["oid"] : undefined;
    out.set(toRepoPath(path), typeof oid === "string" ? oid : null);
  });
  return out;
}

export interface BranchHead {
  readonly branchName: string;
  readonly headOid: string;
}

function branchHeadOf(data: unknown, key: string): BranchHead | null {
  const repository = isRecord(data) ? data["repository"] : undefined;
  const ref = isRecord(repository) ? repository[key] : undefined;
  if (!isRecord(ref)) return null;
  const target = ref["target"];
  const name = ref["name"];
  const oid = isRecord(target) ? target["oid"] : undefined;
  if (typeof name !== "string" || typeof oid !== "string") return null;
  return { branchName: name, headOid: oid };
}

/** Resolve the branch (or the repo's default branch) and its current head oid. */
export async function readBranchHead(
  client: GraphQLClient,
  target: { owner: string; name: string; branch?: string | undefined },
): Promise<BranchHead> {
  const nwo = `${target.owner}/${target.name}`;
  if (target.branch === undefined) {
    const res = await client.request(DEFAULT_BRANCH_QUERY, {
      owner: target.owner,
      name: target.name,
    });
    throwOnErrors(res, `signed-commit: reading the default branch of ${nwo}`);
    const head = branchHeadOf(res.data, "defaultBranchRef");
    if (head === null) throw new Error(`signed-commit: ${nwo} has no resolvable default branch`);
    return head;
  }
  const res = await client.request(NAMED_BRANCH_QUERY, {
    owner: target.owner,
    name: target.name,
    qn: qualifyBranch(target.branch),
  });
  throwOnErrors(res, `signed-commit: reading branch ${target.branch} of ${nwo}`);
  const head = branchHeadOf(res.data, "ref");
  if (head === null) {
    throw new Error(
      `signed-commit: ${nwo} has no branch "${target.branch}" — createCommitOnBranch cannot create one`,
    );
  }
  return head;
}

/** Read the current blob oid of each path at `headOid` (null when absent). */
export async function readBlobOids(
  client: GraphQLClient,
  target: { owner: string; name: string },
  headOid: string,
  paths: readonly string[],
): Promise<Map<string, string | null>> {
  if (paths.length === 0) return new Map();
  const { query, variables } = buildBlobQuery(target.owner, target.name, headOid, paths);
  const res = await client.request(query, variables);
  throwOnErrors(res, `signed-commit: reading existing files in ${target.owner}/${target.name}`);
  return parseBlobQueryResult(res.data, paths);
}
