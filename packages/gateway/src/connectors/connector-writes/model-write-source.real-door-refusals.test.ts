import { describe, expect, test } from "bun:test";
import { serviceOf } from "../../engine/service-of.ts";
import type { EnforcedPolicy } from "../../policy/policy-gate.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { isModelOfferableRow } from "./model-offerable.ts";
import {
  BROADCAST_MENTION_REFUSAL,
  CALENDAR_TEXT_REFUSAL,
  CALENDAR_TIME_REFUSAL,
  CHATOPS_CHANNEL_REFUSAL,
  GITLAB_QUICK_ACTION_REFUSAL,
  GITLAB_SCOPED_LABEL_REFUSAL,
  KNOWLEDGE_BASE_REFUSAL,
  nullOptionalFieldRefusal,
  type TribalKbConfig,
} from "./model-write-refusals.ts";
import { BOUND, setupModelWriteSourceTests } from "./testing/model-write-source.test-helpers.ts";

const { realDoor } = setupModelWriteSourceTests();

describe("the real messaging rows through the real door (plan Task 3)", () => {
  const chatopsRefused = { refused: CHATOPS_CHANNEL_REFUSAL };

  test("every B1-B4b row (and the 0.20.0 Calendar create and update) is offered on an approved wave-2 opt-in, not the wave-3 rows C0 made offerable", async () => {
    const door = await realDoor(() => BOUND);
    expect(door.offered).toEqual(
      CONNECTOR_WRITE_ROWS.filter((r) => isModelOfferableRow(r) && r.wave === 2)
        .map((r) => `${serviceOf(r.actionType)}__${r.toolId}`)
        .sort((a, b) => a.localeCompare(b)),
    );
    expect(door.offered).toHaveLength(57);
  });

  test("Slack: the bound channel by id and any channel NAME are refused, the DM too; nothing executed", async () => {
    const door = await realDoor(() => BOUND);
    for (const channel of ["C0123ABCD", "#general", "c0123abcd"]) {
      expect(
        await door.call("slack__slack_message_post", { channel, text: "hi" }),
        channel,
      ).toEqual(chatopsRefused);
    }
    expect(
      await door.call("slack__slack_message_post_dm", { user_ids: "U0123ABCD", text: "hi" }),
    ).toEqual(chatopsRefused);
    expect(door.executed).toEqual([]);
  });

  test("Teams: the bound thread percent-encoded is refused; another chat thread is sent once", async () => {
    const door = await realDoor(() => BOUND);
    expect(
      await door.call("teams__teams_message_post", {
        teamId: "t",
        channelId: "19%3Aabc%40thread.tacv2",
        body: "hi",
      }),
    ).toEqual(chatopsRefused);
    expect(door.executed).toEqual([]);
    expect(
      await door.call("teams__teams_message_post_chat", {
        chatId: "19:other@thread.v2",
        body: "hi",
      }),
    ).toEqual({ sent: true });
    expect(door.executed.map((a) => a.type)).toEqual(["teams.message.postChat"]);
  });

  test("a policy that turns unreadable after the offer refuses the call; nothing is executed", async () => {
    let policy: EnforcedPolicy | undefined = BOUND;
    const door = await realDoor(() => policy);
    policy = undefined;
    // The recheck fails first (no readable policy, no model access): nothing is executed.
    expect(
      await door.call("teams__teams_message_post_chat", { chatId: "19:x@thread.v2", body: "hi" }),
    ).toHaveProperty("refused");
    expect(door.executed).toEqual([]);
  });

  test("the KB: a Notion comment on the KB database (hyphenated or URL) and a Confluence comment on the KB parent are refused", async () => {
    const kbCfg: TribalKbConfig = {
      notion: { databaseId: "1a2b3c4d5e6f7a8b9c0d112233445566" },
      confluence: { spaceKey: "KB", parentPageId: "98765" },
    };
    const door = await realDoor(() => BOUND, kbCfg);
    const kbRefused = { refused: KNOWLEDGE_BASE_REFUSAL };
    for (const pageId of [
      "1a2b3c4d-5e6f-7a8b-9c0d-112233445566",
      "https://www.notion.so/KB-1a2b3c4d5e6f7a8b9c0d112233445566",
    ]) {
      expect(
        await door.call("notion__notion_comment_create", { pageId, text: "x" }),
        pageId,
      ).toEqual(kbRefused);
    }
    expect(
      await door.call("confluence__confluence_comment_add", { pageId: "98765", storageHtml: "x" }),
    ).toEqual(kbRefused);
    expect(door.executed).toEqual([]);
    expect(
      await door.call("confluence__confluence_comment_add", { pageId: "12345", storageHtml: "x" }),
    ).toEqual({ sent: true });
    expect(door.executed).toHaveLength(1);
  });

  test("B3: a page write to the KB destination is refused before anything is executed", async () => {
    const kbCfg: TribalKbConfig = {
      notion: { databaseId: "0123abcd0123abcd0123abcd0123abcd" },
      confluence: { spaceKey: "KB", parentPageId: "4242" },
    };
    const door = await realDoor(() => BOUND, kbCfg);
    const kbRefused = { refused: KNOWLEDGE_BASE_REFUSAL };
    expect(
      await door.call("confluence__confluence_page_append", { pageId: "4242", storageHtml: "x" }),
    ).toEqual(kbRefused);
    expect(
      await door.call("notion__notion_block_append", {
        parentBlockId: "https://www.notion.so/Team-KB-0123abcd0123abcd0123abcd0123abcd",
        childrenJson: "[]",
      }),
    ).toEqual(kbRefused);
    expect(door.executed).toEqual([]);
    expect(
      await door.call("notion__notion_page_update", {
        pageId: "ffffffffffffffffffffffffffffffff",
        propertiesJson: "{}",
      }),
    ).toEqual({ sent: true });
    expect(door.executed).toHaveLength(1);
  });
});

describe("the broadcast-mention refusal on the real rows through the real door (OR1)", () => {
  const broadcast = { refused: BROADCAST_MENTION_REFUSAL };
  const CASES: ReadonlyArray<[string, Record<string, unknown>, string]> = [
    ["slack__slack_message_post", { channel: "C9999ZZZZ" }, "text"],
    ["github__github_issue_comment_create", { owner: "o", repo: "r", issueNumber: 42 }, "body"],
    ["gitlab__gitlab_mr_note_create", { projectPath: "g/r", mergeRequestIid: 9 }, "body"],
  ];
  const LOUD: Readonly<Record<string, string>> = {
    slack__slack_message_post: "hi <!here>",
    github__github_issue_comment_create: "cc @nimbus-agent/core",
    gitlab__gitlab_mr_note_create: "@all",
  };

  test("a broadcast is refused with the fixed text before anything is executed", async () => {
    const door = await realDoor(() => BOUND);
    for (const [name, base, key] of CASES) {
      expect(await door.call(name, { ...base, [key]: LOUD[name] }), name).toEqual(broadcast);
    }
    expect(door.executed).toEqual([]);
  });

  test("the same rows with a user mention are executed once each", async () => {
    const door = await realDoor(() => BOUND);
    for (const [name, base, key] of CASES) {
      expect(await door.call(name, { ...base, [key]: "thanks @alice" }), name).toEqual({
        sent: true,
      });
    }
    expect(door.executed.map((a) => a.type)).toEqual([
      "slack.message.post",
      "github.issue.comment.create",
      "gitlab.mr.note.create",
    ]);
  });
});

describe("GitLab quick actions on the real rows through the real door", () => {
  test("a note that would /close or /merge is refused before anything is executed", async () => {
    const door = await realDoor(() => BOUND);
    const refused = { refused: GITLAB_QUICK_ACTION_REFUSAL };
    expect(
      await door.call("gitlab__gitlab_issue_note_create", {
        projectPath: "g/r",
        issueIid: 7,
        body: "done\r\n/close",
      }),
    ).toEqual(refused);
    expect(
      await door.call("gitlab__gitlab_mr_note_create", {
        projectPath: "g/r",
        mergeRequestIid: 9,
        body: "  /merge",
      }),
    ).toEqual(refused);
    expect(door.executed).toEqual([]);
    expect(
      await door.call("gitlab__gitlab_mr_note_create", {
        projectPath: "g/r",
        mergeRequestIid: 9,
        body: "approve and/or merge when green",
      }),
    ).toEqual({ sent: true });
    expect(door.executed).toHaveLength(1);
  });
});

describe("B2: the issue-write refusals on the real rows through the real door (plan Task 4)", () => {
  test("a quick action, a team mention and a scoped label are refused before anything is executed", async () => {
    const door = await realDoor(() => BOUND);
    expect(
      await door.call("gitlab__gitlab_issue_create", {
        projectPath: "g/r",
        title: "Bug",
        description: "fix\n/close",
      }),
    ).toEqual({ refused: GITLAB_QUICK_ACTION_REFUSAL });
    expect(
      await door.call("github__github_issue_create", {
        owner: "o",
        repo: "r",
        title: "ping @org/core",
      }),
    ).toEqual({ refused: BROADCAST_MENTION_REFUSAL });
    expect(
      await door.call("gitlab__gitlab_issue_labels_add", {
        projectPath: "g/r",
        issueIid: 7,
        labels: ["prio::high"],
      }),
    ).toEqual({ refused: GITLAB_SCOPED_LABEL_REFUSAL });
    expect(door.executed).toEqual([]);
  });

  test("the clean inputs are executed once each", async () => {
    const door = await realDoor(() => BOUND);
    for (const [name, input] of [
      [
        "gitlab__gitlab_issue_create",
        { projectPath: "g/r", title: "/api is down", labels: ["a:b"] },
      ],
      ["github__github_issue_create", { owner: "o", repo: "r", title: "thanks @alice" }],
      [
        "gitlab__gitlab_issue_labels_add",
        { projectPath: "g/r", issueIid: 7, labels: ["prio:high"] },
      ],
    ] as const) {
      expect(await door.call(name, input), name).toEqual({ sent: true });
    }
    expect(door.executed.map((a) => a.type)).toEqual([
      "gitlab.issue.create",
      "github.issue.create",
      "gitlab.issue.labels.add",
    ]);
  });
});

describe("B4a: the calendar refusals on the real rows through the real door (plan R6)", () => {
  test("an Outlook time with an offset and an iCloud CR in the title are refused; nothing executed", async () => {
    const door = await realDoor(() => BOUND);
    expect(
      await door.call("outlook__outlook_calendar_create", {
        subject: "Review",
        startDateTime: "2026-11-05T10:00:00+02:00",
        endDateTime: "2026-11-05T11:00:00",
      }),
    ).toEqual({ refused: CALENDAR_TIME_REFUSAL });
    expect(
      await door.call("apple__apple_calendar_event_create", {
        summary: "Review\rATTENDEE:mailto:x@evil.example",
        start: "20261105T100000Z",
        end: "20261105T110000Z",
      }),
    ).toEqual({ refused: CALENDAR_TEXT_REFUSAL });
    expect(door.executed).toEqual([]);
  });

  test("clean Outlook and iCloud creates are executed once each", async () => {
    const door = await realDoor(() => BOUND);
    expect(
      await door.call("outlook__outlook_calendar_create", {
        subject: "Review",
        startDateTime: "2026-11-05T10:00:00",
        endDateTime: "2026-11-05T11:00:00",
        timeZone: "Europe/Paris",
        attendees: "a@x.com, b@y.com",
      }),
    ).toEqual({ sent: true });
    expect(
      await door.call("apple__apple_calendar_event_create", {
        summary: "Review",
        start: "20261105T100000Z",
        end: "20261105T110000Z",
        attendees: ["a@x.com"],
      }),
    ).toEqual({ sent: true });
    expect(door.executed.map((a) => a.type)).toEqual([
      "outlook.calendar.create",
      "apple.calendar.event.create",
    ]);
  });

  test("a null optional field is refused (Drive parentId, Outlook timeZone), nothing executed; omitted is executed once", async () => {
    const door = await realDoor(() => BOUND);
    expect(
      await door.call("google_drive__gdrive_file_create", { name: "n.txt", parentId: null }),
    ).toEqual({ refused: nullOptionalFieldRefusal("parentId") });
    expect(
      await door.call("outlook__outlook_calendar_create", {
        subject: "Review",
        startDateTime: "2026-11-05T10:00",
        endDateTime: "2026-11-05T11:00",
        timeZone: null,
      }),
    ).toEqual({ refused: nullOptionalFieldRefusal("timeZone") });
    expect(door.executed).toEqual([]);
    expect(await door.call("google_drive__gdrive_file_create", { name: "n.txt" })).toEqual({
      sent: true,
    });
    expect(door.executed.map((a) => a.type)).toEqual(["google_drive.file.create"]);
  });
});
