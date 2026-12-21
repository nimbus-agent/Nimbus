import { describe, expect, test } from "bun:test";
import { OAUTH_PROVIDERS } from "../auth/oauth-registry.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../connectors/connector-secrets-manifest.ts";
import {
  GENERIC_ROTATE_AT,
  NO_CREDENTIAL,
  OAUTH_ROTATION_TABLE,
  ROTATION_TABLE,
} from "./panic-rotation-table.ts";

/**
 * The provider domains a `rotateAt` link may point at. A link outside this list fails, so a new
 * link is a deliberate choice that a reviewer checks against the provider's own pages.
 */
const PROVIDER_HOSTS = new Set([
  "github.com",
  "docs.gitlab.com",
  "api.slack.com",
  "myaccount.google.com",
  "cloud.google.com",
  "docs.aws.amazon.com",
  "learn.microsoft.com",
  "account.live.com",
  "myapps.microsoft.com",
  "id.atlassian.com",
  "www.notion.so",
  "linear.app",
  "platform.openai.com",
  "platform.claude.com",
  "dashboard.stripe.com",
  "vercel.com",
  "app.netlify.com",
  "discord.com",
  "app.circleci.com",
  "readwise.io",
  "www.zotero.org",
  "appleid.apple.com",
]);

function linksIn(text: string): string[] {
  return text.match(/https:\/\/[^\s)]+/g) ?? [];
}

describe("ROTATION_TABLE", () => {
  test("has exactly one entry per connector service id", () => {
    expect(Object.keys(ROTATION_TABLE).sort()).toEqual(
      Object.keys(CONNECTOR_VAULT_SECRET_KEYS).sort(),
    );
  });

  test("every entry names a credential and where to rotate it", () => {
    for (const [id, row] of Object.entries(ROTATION_TABLE)) {
      expect(row.credential.length, id).toBeGreaterThan(0);
      expect(row.rotateAt.length, id).toBeGreaterThan(0);
    }
  });

  test("an entry without a link says exactly the generic text (or that nothing is held)", () => {
    for (const [id, row] of Object.entries(ROTATION_TABLE)) {
      if (linksIn(row.rotateAt).length > 0) continue;
      if (row.credential === NO_CREDENTIAL) continue;
      expect(row.rotateAt, id).toBe(GENERIC_ROTATE_AT);
    }
  });
});

describe("OAUTH_ROTATION_TABLE", () => {
  test("has exactly one entry per OAuth provider", () => {
    expect(Object.keys(OAUTH_ROTATION_TABLE).sort()).toEqual(Object.keys(OAUTH_PROVIDERS).sort());
  });

  test("an entry without a link says exactly the generic text", () => {
    for (const [id, row] of Object.entries(OAUTH_ROTATION_TABLE)) {
      if (linksIn(row.rotateAt).length === 0) expect(row.rotateAt, id).toBe(GENERIC_ROTATE_AT);
    }
  });
});

test("every link points at a provider's own host", () => {
  const rows = [...Object.values(ROTATION_TABLE), ...Object.values(OAUTH_ROTATION_TABLE)];
  for (const row of rows) {
    for (const link of linksIn(row.rotateAt)) {
      expect(PROVIDER_HOSTS.has(new URL(link).host), link).toBe(true);
    }
  }
});
