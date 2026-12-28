import type { GitHubApi, IssueRef, ProbeResult, Release, RepoPerms } from "./gh-api.ts";

export interface FakeApiCalls {
  probeToken: unknown[][];
  getRepoPermissions: unknown[][];
  listOpenIssues: unknown[][];
  createIssue: unknown[][];
  updateIssue: unknown[][];
  commentIssue: unknown[][];
  closeIssue: unknown[][];
  ensureLabel: unknown[][];
}

/** GitHub without HTTP: it holds its issues in memory and records every call. */
export function createFakeApi(
  opts: {
    probeResults?: Record<string, ProbeResult>;
    repoPerms?: RepoPerms | { status: number };
    repoPermsByRepo?: Record<string, RepoPerms | { status: number }>;
    existingIssues?: IssueRef[];
  } = {},
): GitHubApi & { calls: FakeApiCalls } {
  const calls: FakeApiCalls = {
    probeToken: [],
    getRepoPermissions: [],
    listOpenIssues: [],
    createIssue: [],
    updateIssue: [],
    commentIssue: [],
    closeIssue: [],
    ensureLabel: [],
  };
  let issues = [...(opts.existingIssues ?? [])];
  let nextIssueNumber = 100;
  return {
    calls,
    async getReleaseByTag(_tag: string): Promise<Release | null> {
      return null;
    },
    async getRepoPermissions(ownerRepo, token) {
      calls.getRepoPermissions.push([ownerRepo, token]);
      return opts.repoPermsByRepo?.[ownerRepo] ?? opts.repoPerms ?? { push: true };
    },
    async probeToken(token) {
      calls.probeToken.push([token]);
      return opts.probeResults?.[token] ?? { status: 200, scopes: null };
    },
    async listOpenIssues(label) {
      calls.listOpenIssues.push([label]);
      return issues;
    },
    async createIssue(title, body, labels) {
      calls.createIssue.push([title, body, labels]);
      const number = nextIssueNumber++;
      issues = [...issues, { number, body, createdAt: new Date().toISOString() }];
      return number;
    },
    async updateIssue(num, body) {
      calls.updateIssue.push([num, body]);
      issues = issues.map((i) => (i.number === num ? { ...i, body } : i));
    },
    async commentIssue(num, body) {
      calls.commentIssue.push([num, body]);
    },
    async closeIssue(num, comment) {
      calls.closeIssue.push([num, comment]);
      issues = issues.filter((i) => i.number !== num);
    },
    async ensureLabel(label) {
      calls.ensureLabel.push([label]);
    },
  };
}
