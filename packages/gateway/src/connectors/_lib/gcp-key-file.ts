/** What a sign-in reads from a Google key file: the project the file names, and nothing else. */

import { readFile, stat } from "node:fs/promises";

import { asRecord } from "../../util/json-object.ts";
import { isGcpProjectId } from "../local-auth/local-auth-types.ts";

/** A key file is about 2 KB. A file far larger is something else and is not read. */
const MAX_KEY_FILE_BYTES = 64 * 1024;

export type KeyFileProject =
  | { readonly kind: "project"; readonly id: string }
  /** A workload identity file, for one, names no project. */
  | { readonly kind: "none" }
  /** Not there, no plain file (reading a pipe would never end), too large, or no JSON object. */
  | { readonly kind: "unreadable" };

/**
 * The project a key file names, which Google's own libraries use when none is given. No error leaves this function: a
 * JSON error can quote the text it failed on, and that text may be a private key.
 */
export async function projectOfKeyFile(path: string): Promise<KeyFileProject> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_KEY_FILE_BYTES) return { kind: "unreadable" };
    const key = asRecord(JSON.parse(await readFile(path, "utf8")));
    if (key === undefined) return { kind: "unreadable" };
    const id = key["project_id"];
    return typeof id === "string" && isGcpProjectId(id)
      ? { kind: "project", id }
      : { kind: "none" };
  } catch {
    return { kind: "unreadable" };
  }
}
