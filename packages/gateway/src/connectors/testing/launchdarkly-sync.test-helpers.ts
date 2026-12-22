/** Minimal valid LaunchDarkly flags list response */
export function makeFlagsResponse(flags: unknown[], totalCount = flags.length): string {
  return JSON.stringify({ items: flags, totalCount });
}

/** Minimal valid LaunchDarkly projects list response */
export function makeProjectsResponse(projects: unknown[]): string {
  return JSON.stringify({ items: projects });
}

/** A fully-formed LaunchDarkly feature flag fixture */
export const FULL_FLAG = {
  key: "my-flag",
  name: "My Flag",
  description: "A test flag",
  kind: "boolean",
  tags: ["team-a"],
  temporary: false,
  archived: false,
  creationDate: 1_700_000_000_000,
  variations: [{}, {}],
  environments: {
    production: { on: true, lastModified: 1_700_000_001_000 },
  },
};
