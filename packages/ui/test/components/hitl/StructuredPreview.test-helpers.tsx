export function autoUpdateDetails(overrides: Record<string, unknown> = {}) {
  return {
    displayName: "Notion",
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    channel: "stable",
    changelog: "Fixed parser bug",
    publisherStatus: "verified",
    addedPermissions: {
      network: [],
      filesystem: { read: [], write: [] },
    },
    removedPermissions: {
      network: [],
      filesystem: { read: [], write: [] },
    },
    ...overrides,
  };
}
