import { afterEach, beforeEach } from "bun:test";

import { storedOAuthPayload } from "../../../src/testing/bun-test-support.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";

export const ENSURE_MCP = { ensureSlackMcpRunning: async (): Promise<void> => {} };

export const CURSOR_PREFIX = "nimbus-slk1:";

export function encodeCursor(payload: unknown): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/** The fixture of the current test: index, Vault with a Slack token, and the answers of `fetch`. */
export let fixture: ConnectorSyncFixture;

/** Gives each test of the calling file its own `fixture`. Call it once, at the top of the file. */
export function setupSlackFixture(): void {
  beforeEach(async () => {
    fixture = createConnectorSyncFixture();
    fixture.fetchMock.install();
    await fixture.vault.set("slack.oauth", storedOAuthPayload("slack-stub-token"));
  });

  afterEach(() => {
    fixture.cleanup();
  });
}
