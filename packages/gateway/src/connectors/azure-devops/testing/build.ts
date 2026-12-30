/** Made-up builds as Azure DevOps lists them. */

import { ADA } from "./pull-request.ts";

export const BUILD_PLACE = {
  org: "acme",
  project: { id: "p-1", name: "Pay Team" },
  projects: [
    { id: "p-1", name: "Pay Team" },
    { id: "11111111-2222-3333-4444-555555555555", name: "Shared Code" },
  ],
} as const;

/** A finished build of code on GitHub. The last lines are what must never be stored. */
export const BUILD: Readonly<Record<string, unknown>> = {
  id: 501,
  buildNumber: "20261230.4",
  status: "completed",
  result: "succeeded",
  reason: "individualCI",
  queueTime: "2026-12-30T10:00:00.123Z",
  startTime: "2026-12-30T10:01:00Z",
  finishTime: "2026-12-30T10:09:00.5Z",
  sourceBranch: "refs/heads/main",
  sourceVersion: "a".repeat(40),
  definition: { id: 7, name: "Deploy shop", path: "\\Release\\Shop" },
  repository: { id: "Acme/Shop", type: "GitHub", url: "https://github.com:443/Acme/Shop" },
  requestedFor: ADA,
  tags: ["prod"],
  triggerInfo: { "ci.message": "SECRET-message" },
  parameters: '{"key":"SECRET-parameter"}',
  templateParameters: { key: "SECRET-template" },
  properties: { key: "SECRET-property" },
  demands: ["SECRET-demand"],
  logs: { url: "https://dev.azure.com/SECRET-log" },
};

export const PULL_REQUEST_BUILD = {
  reason: "pullRequest",
  sourceBranch: "refs/pull/12/merge",
  sourceVersion: "f".repeat(40),
  triggerInfo: {
    "pr.number": "12",
    "pr.sourceBranch": "feature/pay",
    "pr.sourceSha": "b".repeat(40),
    "pr.isFork": "False",
    "pr.title": "SECRET-title",
  },
};

/** What Azure DevOps says of a pull request in Azure Repos: the trigger names only its number (seen 2026-12-30). */
export const AZURE_PULL_REQUEST_BUILD = {
  reason: "pullRequest",
  sourceBranch: "refs/pull/2/merge",
  sourceVersion: "f".repeat(40),
  triggerInfo: { "pr.number": "2", "pr.isFork": "False", "pr.triggerRepository.Type": "TfsGit" },
  parameters: JSON.stringify({
    "system.pullRequest.sourceBranch": "refs/heads/feature/pay-button",
    "system.pullRequest.sourceCommitId": "c".repeat(40),
    "system.pullRequest.sourceRepositoryUri": "https://SECRET-uri",
    key: "SECRET-parameter",
  }),
};

/** Code in Azure Repos: `url` as Microsoft's description shows it. */
export const azureCode = (url: string | undefined, name = "API"): Record<string, unknown> => ({
  repository: { id: "99999999-2222-3333-4444-555555555555", type: "TfsGit", name, url },
});
