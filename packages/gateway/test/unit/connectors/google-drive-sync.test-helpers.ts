import { afterEach, beforeEach } from "bun:test";
import type { SyncContext } from "../../../src/sync/types.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
export const ENSURE_MCP = { ensureGoogleDriveRunning: async (): Promise<void> => {} };
export const CURSOR_PREFIX = "nimbus-gdrv1:";
export const FILES_LIST_PREFIX = "https://www.googleapis.com/drive/v3/files?";
export const START_TOKEN_RE =
  /^https:\/\/www\.googleapis\.com\/drive\/v3\/changes\/startPageToken\?/;
export const FILES_LIST_RE = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\?/;
export const CHANGES_LIST_RE = /^https:\/\/www\.googleapis\.com\/drive\/v3\/changes\?/;
// The one-time Docs re-list already finished at this depth, so a delta call makes no listing call.
export const RELIST_DONE = { doneAt: "full" } as const;

export function encodeCursor(payload: unknown): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupGoogleDriveSyncTests() {
  const tokenState: { throwNext: boolean; value: string } = {
    throwNext: false,
    value: "google-drive-stub-token",
  };

  const tokenAccessor = async (): Promise<string> => {
    if (tokenState.throwNext) {
      throw new Error("refresh failed");
    }
    return tokenState.value;
  };

  let fixture: ConnectorSyncFixture;

  /** The sync context with its access-token getter injected (no process-wide module mock). */
  function driveCtx(): SyncContext {
    return { ...fixture.createSyncContext("google_drive"), accessToken: tokenAccessor };
  }

  beforeEach(() => {
    fixture = createConnectorSyncFixture();
    fixture.fetchMock.install();
    tokenState.throwNext = false;
    tokenState.value = "google-drive-stub-token";
  });

  afterEach(() => {
    fixture.cleanup();
  });

  return {
    tokenState,
    get fixture() {
      return fixture;
    },
    driveCtx,
  };
}
