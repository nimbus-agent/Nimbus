/** The seams of `nimbus extension clone`, what it plans and fetches, and how it refuses. */

import type { IPCClient } from "../../ipc-client/index.ts";

export interface CloneDeps {
  client: IPCClient;
  cwd: string;
  tmpDir: string;
  now: () => Date;
  log: (s: string) => void;
  err: (s: string) => void;
}
export const ARCHIVE_NAME = "package.tgz";

export interface Plan {
  id: string;
  registry?: string;
  version?: string;
  /** Absolute; checked absent (with an existing parent) before any IPC, created by clone. */
  into: string;
  publisher?: string;
  newId?: string;
  json: boolean;
}

export interface CloneSource {
  id: string;
  version: string;
  channel: string;
  registry: string;
  publisherId: string;
  keyFingerprint: string;
  verifiedPublisher: { github: string; verifiedAt: string } | null;
  packageSha256: string;
  archivePath: string;
}

/** A refusal with its exit code; its message is printed as is. */
export class CloneRefusal extends Error {
  constructor(
    message: string,
    readonly exitCode: 1 | 2,
  ) {
    super(message);
  }
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}

export function optionalString(key: string, v: string | undefined): Record<string, string> {
  return v === undefined ? {} : { [key]: v };
}
