import type { Database } from "bun:sqlite";
import { insertPerson } from "../../people/person-store.ts";

export function seedPerson(
  db: Database,
  overrides: {
    id: string;
    displayName?: string | null;
    canonicalEmail?: string | null;
    githubLogin?: string | null;
    slackHandle?: string | null;
    linked?: boolean;
    metadata?: Record<string, unknown>;
  },
): void {
  insertPerson(db, {
    id: overrides.id,
    displayName: overrides.displayName ?? null,
    canonicalEmail: overrides.canonicalEmail ?? null,
    githubLogin: overrides.githubLogin ?? null,
    gitlabLogin: null,
    slackHandle: overrides.slackHandle ?? null,
    linearMemberId: null,
    jiraAccountId: null,
    notionUserId: null,
    bitbucketUuid: null,
    microsoftUserId: null,
    discordUserId: null,
    linked: overrides.linked ?? true,
    metadata: overrides.metadata ?? {},
  });
}
