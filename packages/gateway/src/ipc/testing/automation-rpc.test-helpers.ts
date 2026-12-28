import type { Database } from "bun:sqlite";
import { insertExtensionRow } from "../../automation/extension-store.ts";

/** An installed extension's row, for `automation-rpc.extension-read` and `.extension-lifecycle`. */
export function seedExtensionRow(db: Database, id: string, installPath: string): void {
  insertExtensionRow(db, {
    id,
    version: "1.0.0",
    install_path: installPath,
    manifest_hash: "deadbeef",
    entry_hash: "beefcafe",
    installed_at: Date.now(),
    last_verified_at: Date.now(),
  });
}
