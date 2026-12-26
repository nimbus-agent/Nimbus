import { describe, expect, test } from "bun:test";

import type { IPCClient } from "../ipc-client/index.ts";
import { readFolderNotices } from "./folder-notice.ts";

function client(answer: () => unknown): IPCClient {
  return { call: async () => answer() } as unknown as IPCClient;
}

const row = (path: string, state: string, more: Record<string, unknown> = {}) => ({
  path,
  state,
  codeIndex: false,
  fromConfig: true,
  ...more,
});

describe("readFolderNotices", () => {
  test("names a folder that adds nothing, with the setting that would help", async () => {
    const [notice] = await readFolderNotices(client(() => ({ roots: [row("/a", "nothing")] })));
    expect(notice?.missing).toBe(false);
    expect(notice?.line).toContain("Folder adds nothing to the index: /a.");
    expect(notice?.line).toContain("code_index = true");
    expect(notice?.line).toContain("Finding files by name in it still works.");
  });

  test("no code_index hint when it is on, or when the folder is not from nimbus.toml", async () => {
    const notices = await readFolderNotices(
      client(() => ({
        roots: [
          row("/a", "nothing", { codeIndex: true }),
          row("/b", "nothing", { fromConfig: false }),
        ],
      })),
    );
    expect(notices).toHaveLength(2);
    for (const n of notices) expect(n.line).not.toContain("code_index");
  });

  test("a missing folder is reported as missing, not as adding nothing", async () => {
    const [notice] = await readFolderNotices(client(() => ({ roots: [row("/gone", "missing")] })));
    expect(notice).toEqual({ line: "Folder missing: /gone", missing: true });
  });

  test("says nothing for folders that add items or have not been scanned", async () => {
    const answer = { roots: [row("/a", "found"), row("/b", "not_scanned"), 5, { path: 1 }] };
    expect(await readFolderNotices(client(() => answer))).toEqual([]);
  });

  test("an older gateway, or an unexpected answer, is no error", async () => {
    expect(
      await readFolderNotices(
        client(() => {
          throw new Error("Method not found");
        }),
      ),
    ).toEqual([]);
    expect(await readFolderNotices(client(() => undefined))).toEqual([]);
    expect(await readFolderNotices(client(() => ({ roots: "no" })))).toEqual([]);
  });

  test("control characters in a path are not printed", async () => {
    const [notice] = await readFolderNotices(
      client(() => ({ roots: [row("/a\u001b[31m", "missing")] })),
    );
    expect(notice?.line).not.toContain("\u001b");
  });
});
