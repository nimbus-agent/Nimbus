// The GraphQL documents the Linear sync sends.

/** The issue fields BOTH queries select, so a snapshot member is mapped exactly like a synced one. */
export const ISSUE_FIELDS = `
  id
  identifier
  title
  description
  updatedAt
  url
  creator {
    id
    name
    email
  }
  assignee {
    id
    name
    email
  }
  createdAt
  completedAt
  canceledAt
  dueDate
  state {
    name
    type
  }
  parent {
    identifier
  }
  project {
    id
    name
  }
`;

export const SYNC_QUERY = `
query LinearSync($first: Int!, $after: String, $gt: DateTimeOrDuration!) {
  issues(first: $first, after: $after, filter: { updatedAt: { gt: $gt } }, orderBy: updatedAt) {
    nodes {
      ${ISSUE_FIELDS}
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
`;

/** The authenticated user's open Linear work, most recently touched first. */
export const SNAPSHOT_QUERY = `
query LinearOpenWork($after: String) {
  viewer {
    assignedIssues(first: 100, after: $after, filter: { state: { type: { nin: ["completed", "canceled"] } } }, orderBy: updatedAt) {
      nodes {
        ${ISSUE_FIELDS}
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
}
`;
