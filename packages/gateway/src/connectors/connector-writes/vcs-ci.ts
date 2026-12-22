// packages/gateway/src/connectors/connector-writes/vcs-ci.ts
// The source-control and CI write rows, assembled from `vcs-ci/`. Their order is the table's order.
import type { ConnectorWriteRow } from "./types.ts";
import { CI_RUN_ROWS } from "./vcs-ci/ci-run-rows.ts";
import { PULL_REQUEST_ROWS } from "./vcs-ci/pull-request-rows.ts";
import { REF_COMMIT_AND_MERGE_ROWS } from "./vcs-ci/ref-commit-and-merge-rows.ts";

export {
  emptyUpdateGuard,
  selectGithubPrBase,
  selectGithubPrIdentity,
  selectGithubPrUpdate,
  selectGithubRefSha,
  selectGitlabMrIdentity,
  selectGitlabMrUpdate,
} from "./vcs-ci/update-readers.ts";

export const VCS_CI_ROWS: readonly ConnectorWriteRow[] = [
  ...PULL_REQUEST_ROWS,
  ...REF_COMMIT_AND_MERGE_ROWS,
  ...CI_RUN_ROWS,
];
