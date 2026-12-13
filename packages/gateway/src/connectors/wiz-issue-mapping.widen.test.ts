import { expect, test } from "bun:test";
import { mapWizIssueToItem } from "./wiz-issue-mapping.ts";

const CTX = { apiBaseUrl: "https://api.app.wiz.io/graphql", syncedAt: 1 };

test("wiz carries repo_url only when present", () => {
  const withRepo = mapWizIssueToItem(
    { id: "i1", entity: { id: "e1", repoUrl: "https://github.com/acme/pay" } },
    CTX,
  );
  expect(withRepo?.metadata["repo_url"]).toBe("https://github.com/acme/pay");
  expect(withRepo?.metadata["entity_id"]).toBe("e1");
  const without = mapWizIssueToItem({ id: "i1", entity: { id: "e1" } }, CTX);
  expect("repo_url" in (without?.metadata ?? {})).toBe(false);
});
