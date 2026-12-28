/** Shared set-up of the startup verification tests (`verify-extensions.*.test.ts`). */

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "pino";
import { insertExtensionRow } from "../../automation/extension-store.ts";

export function memoryLogger(): { logger: Logger; warns: unknown[]; errors: unknown[] } {
  const warns: unknown[] = [];
  const errors: unknown[] = [];
  const logger = {
    warn: (o: unknown, msg?: string) => {
      warns.push({ o, msg });
    },
    error: (o: unknown, msg?: string) => {
      errors.push({ o, msg });
    },
  } as Logger;
  return { logger, warns, errors };
}

export function stageMinimalExtension(
  db: Database,
  extensionsDir: string,
  id: string,
  version: string,
  manifestExtra: Record<string, unknown> = {},
): string {
  const dir = join(extensionsDir, id);
  mkdirSync(join(dir, "dist"), { recursive: true });
  const mfBytes = Buffer.from(
    JSON.stringify({ id, version, permissions: {}, ...manifestExtra }),
    "utf8",
  );
  const entryText = "export default {};";
  writeFileSync(join(dir, "nimbus.extension.json"), mfBytes);
  writeFileSync(join(dir, "dist", "index.js"), entryText);
  const now = Date.now();
  insertExtensionRow(db, {
    id,
    version,
    install_path: dir,
    manifest_hash: createHash("sha256").update(mfBytes).digest("hex"),
    entry_hash: createHash("sha256").update(entryText).digest("hex"),
    enabled: 1,
    installed_at: now,
    last_verified_at: now,
  });
  return dir;
}
