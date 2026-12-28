// The mocks have to be in place before the command module below is loaded.
import "../../../test/helpers/cli-mocks.ts";

const peopleMod = await import("../people.ts");
export const { runPeople } = peopleMod;

export function fakePerson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "p1",
    displayName: "Alice",
    canonicalEmail: "alice@example.com",
    githubLogin: "alice",
    gitlabLogin: null,
    slackHandle: null,
    linearMemberId: null,
    jiraAccountId: null,
    notionUserId: null,
    linked: true,
    ...overrides,
  };
}
