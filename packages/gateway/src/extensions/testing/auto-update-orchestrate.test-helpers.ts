import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AvailableUpdate } from "../auto-update-types.ts";

export const sha = (s: string): string =>
  createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");

export const MANIFEST_V11 = JSON.stringify({ id: "com.example.a", version: "1.1.0" });

/** Writes a minimal real package (manifest + default entry) so the measured hashes are known. */
export async function writePackage(
  dir: string,
  manifestText: string,
  entryText: string,
): Promise<void> {
  await mkdir(join(dir, "dist"), { recursive: true });
  await writeFile(join(dir, "nimbus.extension.json"), manifestText);
  await writeFile(join(dir, "dist", "index.js"), entryText);
}

export function mkAvailable(overrides: Partial<AvailableUpdate> = {}): AvailableUpdate {
  return {
    id: "com.example.a",
    displayName: "A",
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    channel: "stable",
    changelog: "",
    publisherStatus: "verified",
    manifestHash: sha(MANIFEST_V11),
    signatureB64: `${"B".repeat(86)}==`,
    entryHash: sha("entry-v1.1"),
    packageSha256: "f".repeat(64),
    packageSizeBytes: 100,
    sourceRegistry: "main",
    rootFingerprint: "c".repeat(32),
    packagePath: "extensions/com.example.a/1.1.0/package.tgz",
    permissionDiff: {
      network: { added: [], removed: [] },
      filesystem: {
        read: { added: [], removed: [] },
        write: { added: [], removed: [] },
      },
    },
    verificationStatus: "verified",
    detectedAt: 0,
    ...overrides,
  };
}
