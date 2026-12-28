import type { Server } from "bun";
import { Updater, type UpdaterOptions } from "../updater.ts";
import { makeKeypair } from "./updater-test-fixtures.ts";

export const kp = makeKeypair();

/** One test file's own state. Call it once, at the top of the file. */
export function setupUpdaterTests() {
  let server: Server<undefined>;

  let downloadServer: Server<undefined>;

  function makeUpdater(overrides?: Partial<UpdaterOptions>): Updater {
    return new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
      // A no-op installer by default: without one `applyUpdate` refuses up front (R1), and these
      // tests exercise what happens AFTER that gate. The refusal has its own describe block.
      invokeInstaller: async () => {},
      ...overrides,
    });
  }

  return {
    get server() {
      return server;
    },
    set server(value: typeof server) {
      server = value;
    },
    get downloadServer() {
      return downloadServer;
    },
    set downloadServer(value: typeof downloadServer) {
      downloadServer = value;
    },
    makeUpdater,
  };
}
