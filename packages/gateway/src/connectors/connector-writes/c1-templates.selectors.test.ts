import { describe, expect, test } from "bun:test";
import {
  selectDriveFileMove,
  selectDriveFileRename,
  selectDriveFileTrash,
  selectOnedriveItemMove,
} from "./files.ts";
import { selectPagerdutyIncident } from "./incident.ts";
import { CLEAN, mcp, rowOf } from "./testing/c1-templates.test-helpers.ts";
import { selectGithubPrIdentity } from "./vcs-ci.ts";

const fieldMap = (fields: readonly { label: string; value: string }[]): Record<string, string> =>
  Object.fromEntries(fields.map((f) => [f.label, f.value]));

describe("C1 selectors", () => {
  const DRIVE_FILE = {
    id: "F1",
    name: "Q3 plan.md",
    mimeType: "text/markdown",
    shared: true,
    trashed: false,
    parents: ["D1", "D9"],
    owners: [{ emailAddress: "me@example.com" }, { emailAddress: "you@example.com" }],
  };
  const DRIVE_FOLDER = {
    id: "D2",
    name: "Archive",
    mimeType: "application/vnd.google-apps.folder",
    shared: false,
  };

  test("Drive rename and trash: name, type, shared, owner, trash; the trash warns who loses access", () => {
    const rename = fieldMap(selectDriveFileRename(mcp(DRIVE_FILE)));
    expect(rename).toEqual({
      "Current name": "Q3 plan.md",
      Type: "text/markdown",
      Shared: "yes",
      Owner: "me@example.com and 1 more",
    });
    const trash = fieldMap(selectDriveFileTrash(DRIVE_FILE));
    expect(trash["Shared"]).toBe(
      "yes: everyone it is shared with loses access until it is restored",
    );
    expect(fieldMap(selectDriveFileTrash({ name: "x", trashed: true }))["In trash"]).toBe("yes");
    expect(
      fieldMap(selectDriveFileRename({ name: "d", mimeType: DRIVE_FOLDER.mimeType }))["Type"],
    ).toBe("folder");
  });

  test("Drive move: the file, its folders, and the destination (a non-folder and a shared folder are flagged)", () => {
    const f = fieldMap(selectDriveFileMove(mcp(DRIVE_FILE), undefined, mcp(DRIVE_FOLDER)));
    expect(f["Folders"]).toBe("D1, D9");
    expect(f["Destination folder"]).toBe("Archive");
    expect(f["Destination type"]).toBe("folder");
    expect(f["Destination shared"]).toBe("no");
    const bad = fieldMap(
      selectDriveFileMove(DRIVE_FILE, undefined, {
        name: "n.txt",
        mimeType: "text/plain",
        shared: true,
      }),
    );
    expect(bad["Destination type"]).toBe("not a folder (text/plain): Drive will refuse the move");
    expect(bad["Destination shared"]).toBe(
      "yes: the moved file becomes visible to everyone this folder is shared with",
    );
    // No parents in the reply: the Folders field is omitted, never shown empty.
    expect(
      fieldMap(selectDriveFileMove({ name: "x" }, undefined, DRIVE_FOLDER))["Folders"],
    ).toBeUndefined();
  });

  test("Drive: a reply with no name throws (the prompt reads unavailable), values are capped", () => {
    expect(() => selectDriveFileRename({ mimeType: "x" })).toThrow();
    expect(() => selectDriveFileMove(DRIVE_FILE, undefined, { mimeType: "x" })).toThrow();
    expect(() => selectDriveFileTrash("not an object")).toThrow();
    const long = "n".repeat(5000);
    expect(fieldMap(selectDriveFileRename({ name: long }))["Current name"]).toContain(
      "more characters not shown",
    );
  });

  test("OneDrive move: the item, its parent, whether it is shared, and the destination", () => {
    const item = {
      name: "report.docx",
      file: { mimeType: "application/msword" },
      parentReference: { id: "P1", path: "/drive/root:/Docs" },
      shared: { scope: "users" },
    };
    const f = fieldMap(
      selectOnedriveItemMove(mcp(item), undefined, mcp({ name: "Archive", folder: {} })),
    );
    expect(f).toEqual({
      Name: "report.docx",
      Type: "file",
      Parent: "/drive/root:/Docs",
      Shared: "yes: others can open it",
      "Destination folder": "Archive",
      "Destination type": "folder",
    });
    const bare = fieldMap(
      selectOnedriveItemMove({ name: "a", folder: {}, parentReference: { id: "P1" } }, undefined, {
        name: "b",
      }),
    );
    expect(bare["Type"]).toBe("folder");
    expect(bare["Parent"]).toBe("P1");
    expect(bare["Shared"]).toBe("no");
    expect(bare["Destination type"]).toBe("not a folder: OneDrive will refuse the move");
    expect(fieldMap(selectOnedriveItemMove({ name: "z" }, undefined, { name: "b" }))["Type"]).toBe(
      "item",
    );
    expect(() => selectOnedriveItemMove({ file: {} }, undefined, { name: "b" })).toThrow();
    expect(() => selectOnedriveItemMove({ name: "a" }, undefined, {})).toThrow();
  });

  test("GitHub pull request close: title, state, branches, draft, author; never the body", () => {
    const pr = {
      title: "Add retries",
      body: "PRIVATE BODY TEXT",
      state: "open",
      merged: false,
      draft: false,
      head: { ref: "feat/retries" },
      base: { ref: "main" },
      user: { login: "octocat" },
    };
    const f = fieldMap(selectGithubPrIdentity(mcp(pr)));
    expect(f).toEqual({
      Title: "Add retries",
      State: "open",
      Branches: "feat/retries -> main",
      Draft: "no",
      Author: "octocat",
    });
    expect(JSON.stringify(f)).not.toContain("PRIVATE BODY");
    expect(fieldMap(selectGithubPrIdentity({ ...pr, state: "closed" }))["State"]).toBe(
      "closed: it is already closed",
    );
    expect(
      fieldMap(selectGithubPrIdentity({ ...pr, state: "closed", merged: true }))["State"],
    ).toBe("merged: closing it does nothing");
    expect(fieldMap(selectGithubPrIdentity({ title: "t", draft: true }))).toEqual({
      Title: "t",
      Draft: "yes",
    });
    expect(() => selectGithubPrIdentity({ state: "open" })).toThrow();
  });

  test("PagerDuty incident: unwrapped from {incident}, summaries only, a no-op status is shown", () => {
    const inc = {
      incident: {
        id: "PABC123",
        title: "Disk full on db-1",
        status: "resolved",
        urgency: "high",
        service: { id: "S1", summary: "Payments DB" },
        assignments: [{ assignee: { summary: "Ada" } }, { assignee: { summary: "Bob" } }, { x: 1 }],
        escalation_policy: { summary: "Default" },
        escalation_level: 2,
        priority: { summary: "P1" },
      },
    };
    expect(fieldMap(selectPagerdutyIncident(mcp(inc)))).toEqual({
      Title: "Disk full on db-1",
      Status: "resolved",
      Urgency: "high",
      Service: "Payments DB",
      "Assigned to": "Ada, Bob",
      "Escalation policy": "Default",
      "Escalation level": "2",
      Priority: "P1",
    });
    expect(
      fieldMap(selectPagerdutyIncident({ incident: { summary: "S", assignments: [] } })),
    ).toEqual({ Title: "S", "Assigned to": "(nobody)" });
    expect(() => selectPagerdutyIncident({ id: "x", title: "t" })).toThrow();
    expect(() => selectPagerdutyIncident({ incident: [] })).toThrow();
    expect(() => selectPagerdutyIncident({ incident: { status: "triggered" } })).toThrow();
  });

  test("each reader's args builds its read from the input, and refuses an id that is not a string", () => {
    for (const id of ["gdrive_file_move", "gdrive_file_rename", "gdrive_file_trash"] as const) {
      expect(rowOf(id).before?.args({ fileId: "" })).toBeUndefined();
      expect(rowOf(id).before?.args({ fileId: 7 })).toBeUndefined();
      expect(rowOf(id).before?.args({ fileId: "F1" })).toEqual({ fileId: "F1" });
    }
    const move = rowOf("gdrive_file_move").before;
    expect(move?.also?.args({ newParentId: "D2" })).toEqual({ fileId: "D2" });
    expect(move?.also?.args({ newParentId: null })).toBeUndefined();
    const pr = rowOf("github_pr_close").before;
    expect(pr?.args({ owner: "acme", repo: "api", pullNumber: 42 })).toEqual({
      owner: "acme",
      repo: "api",
      pullNumber: 42,
    });
    expect(pr?.args({ owner: "acme", repo: "api", pullNumber: "42" })).toEqual({
      owner: "acme",
      repo: "api",
      pullNumber: 42,
    });
    for (const bad of [0, -1, 1.5, "4x", "", "0", null, undefined, Number.NaN, {}, [42]]) {
      expect(
        pr?.args({ owner: "acme", repo: "api", pullNumber: bad }),
        String(bad),
      ).toBeUndefined();
    }
    for (const bad of [7, "", null, undefined, {}, ["a"]]) {
      expect(pr?.args({ owner: bad, repo: "api", pullNumber: 42 }), String(bad)).toBeUndefined();
      expect(pr?.args({ owner: "acme", repo: bad, pullNumber: 42 }), String(bad)).toBeUndefined();
    }
    const od = rowOf("onedrive_item_move").before;
    expect(od?.args({ itemId: "I1" })).toEqual({ itemId: "I1" });
    expect(od?.also?.args({ newParentId: "P2" })).toEqual({ itemId: "P2" });
    expect(od?.args({ itemId: undefined })).toBeUndefined();
    const pd = rowOf("pd_incident_resolve").before;
    expect(pd?.args({ incidentId: "PABC123" })).toEqual({ incidentId: "PABC123" });
    expect(pd?.args({ incidentId: 5 })).toBeUndefined();
    expect(rowOf("github_pr_close").before?.args(CLEAN.github_pr_close)).toEqual(
      CLEAN.github_pr_close,
    );
  });
});
