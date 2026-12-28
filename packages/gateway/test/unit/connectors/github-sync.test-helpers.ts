import { afterEach, beforeEach } from "bun:test";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
export const ENSURE_MCP = { ensureGithubMcpRunning: async (): Promise<void> => {} };
export const CURSOR_PREFIX = "nimbus-ghub1:";

export const USER_URL = "https://api.github.com/user";
export const EVENTS_RE = /^https:\/\/api\.github\.com\/users\/[^/]+\/events\?per_page=100$/;

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupGithubSyncTests() {
  let fixture: ConnectorSyncFixture;

  beforeEach(async () => {
    fixture = createConnectorSyncFixture();
    fixture.fetchMock.install();
    await fixture.vault.set("github.pat", "github-stub-pat");
  });

  afterEach(() => {
    fixture.cleanup();
  });

  return {
    get fixture() {
      return fixture;
    },
  };
}
