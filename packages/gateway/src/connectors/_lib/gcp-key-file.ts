/** What a sign-in reads from a Google key file: the project the file names, and nothing else. */

import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { asRecord } from "../../util/json-object.ts";
import { isGcpProjectId } from "../local-auth/local-auth-types.ts";

/** A key file is about 2 KB. A file far larger is something else and is not read. */
const MAX_KEY_FILE_BYTES = 64 * 1024;

/** With `O_NONBLOCK` the open of a named pipe returns at once instead of waiting for a writer. Windows has none. */
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

export type KeyFileProject =
  | { readonly kind: "project"; readonly id: string }
  /** A workload identity file, for one, names no project. */
  | { readonly kind: "none" }
  /** Not there, no plain file, too large, or no JSON object. */
  | { readonly kind: "unreadable" };

/** The text of a plain file, or undefined. Checked and read through one handle, so it cannot be swapped in between. */
async function readPlainFile(path: string): Promise<string | undefined> {
  const file = await open(path, READ_FLAGS);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_KEY_FILE_BYTES) return undefined;
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

/**
 * The project a key file names, which Google's own libraries use when none is given. No error leaves this function: a
 * JSON error can quote the text it failed on, and that text may be a private key.
 */
export async function projectOfKeyFile(path: string): Promise<KeyFileProject> {
  try {
    const text = await readPlainFile(path);
    const key = text === undefined ? undefined : asRecord(JSON.parse(text));
    if (key === undefined) return { kind: "unreadable" };
    const id = key["project_id"];
    return typeof id === "string" && isGcpProjectId(id)
      ? { kind: "project", id }
      : { kind: "none" };
  } catch {
    return { kind: "unreadable" };
  }
}
