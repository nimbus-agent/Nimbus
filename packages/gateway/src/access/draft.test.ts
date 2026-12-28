/** `nimbus access draft` over a stored review, the real executors and dispatcher, and a faked GitHub. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type AccessDraftOutcome, draftAccess } from "./draft.ts";
import { type DraftPlan, draftBody, draftBranch } from "./draft-plan.ts";
import { readAccessState } from "./read.ts";
import {
  type FakeGithub,
  failure,
  fakeGithub,
  HEAD,
  MAPPING,
} from "./testing/access-draft.test-helpers.ts";
import {
  type Account,
  allow,
  arn,
  type Harness,
  harness,
  type Use,
} from "./testing/access-sync.test-helpers.ts";
import { DAY_MS } from "./unused.ts";

const POLICY = arn("policy/p");
const ONE: Account = {
  roles: [{ name: "secret-role", attached: ["p"] }],
  policies: [{ name: "p", document: allow(["s3:GetObject", "sqs:SendMessage"]) }],
};
const FILE = `resource "aws_iam_policy" "p" {
  name = "p"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "s3:GetObject",
        "sqs:SendMessage",
      ]
      Resource = "*"
    }]
  })
}
`;
const EDITED = FILE.replace('        "sqs:SendMessage",\n', "");

let h: Harness;
let g: FakeGithub;
/** `sqs` is unused for 40 days, `s3` was used today. */
async function watched(account = ONE, use?: Record<string, Use>, days = 31): Promise<void> {
  h = harness(account, use);
  if (use === undefined) {
    const at = h.now + days * DAY_MS;
    h.use = { [POLICY]: { s3: at, sqs: h.now - 9 * DAY_MS } };
  }
  await h.syncFor(days);
  g = fakeGithub(h, FILE);
}
beforeEach(() => watched());
afterEach(() => h.db.close());

const tools = (): string[] => g.calls.map((c) => c.tool);
const why = (outcome: AccessDraftOutcome): string =>
  outcome.outcome === "stopped" ? outcome.reason : "opened";

describe("a draft that goes through", () => {
  test("reads the listed files, then makes a branch, a commit and a pull request", async () => {
    expect(await g.draft()).toEqual({
      outcome: "opened",
      policy: "p",
      repo: "acme/infra",
      branch: "nimbus/least-privilege-p-0badcafe",
      pullRequest: "https://github.com/acme/infra/pull/7",
      removed: ["sqs:SendMessage"],
    });
    expect(tools()).toEqual([
      "github_files_get",
      "github_branch_create",
      "github_commit_prepare",
      "github_file_commit",
      "github_pr_create",
    ]);
    const [, branch, , commit, pr] = g.calls.map((c) => c.input);
    expect(branch).toMatchObject({ fromRef: "main", expectedSha: HEAD });
    expect(commit).toMatchObject({
      branch: "nimbus/least-privilege-p-0badcafe",
      expectedHeadSha: HEAD,
      files: [{ path: "iam.tf", content: EDITED }],
    });
    expect(pr).toMatchObject({ head: "nimbus/least-privilege-p-0badcafe", base: "main" });
    expect(g.prompts.map((p) => p.actionType)).toEqual([
      "github.branch.create",
      "github.file.commit",
      "github.pr.create",
    ]);
  });

  test("says when each was last used, and names no account, ARN or holder", async () => {
    await g.draft();
    const sent = JSON.stringify(g.calls.slice(1));
    expect(sent).toContain("last use of anything of `sqs` on 2025-12-23");
    expect(sent).toContain("Remove 1 unused permission from the IAM policy `p`");
    for (const secret of ["123456789012", "arn:", "secret-role"]) {
      expect(sent).not.toContain(secret);
    }
  });

  test("an account id in the policy's own name stays out of what GitHub shows", async () => {
    h.db.close();
    const name = "p-123456789012";
    const document = allow(["s3:GetObject", "sqs:SendMessage"]);
    await watched(
      { roles: [{ name: "r", attached: [name] }], policies: [{ name, document }] },
      { [arn(`policy/${name}`)]: { s3: null, sqs: null } },
    );
    g.files["iam.tf"] = FILE.replace('name = "p"', `name = "${name}"`);
    const done = await g.draft({ policy: name, only: ["sqs:SendMessage"] });
    expect(done).toMatchObject({
      outcome: "opened",
      policy: name,
      branch: "nimbus/least-privilege-p-account-0badcafe",
    });
    const [, , , commit, pr] = g.calls.map((c) => c.input);
    expect(pr?.["title"]).toBe("Remove 1 unused permission from the IAM policy `p-<account>`");
    expect(JSON.stringify([commit?.["message"], pr])).not.toContain("123456789012");
  });

  test("an inline policy, by its key, and one entry of two", async () => {
    h.db.close();
    const role = arn("role/ci");
    await watched(
      { roles: [{ name: "ci", inline: { a: allow(["s3:Get*", "sqs:*", "sns:*"]) } }] },
      { [role]: { s3: null, sqs: null, sns: null } },
    );
    g.files["iam.tf"] = `resource "aws_iam_role_policy" "x" {
  name   = "a"
  role   = "ci"
  policy = jsonencode(${JSON.stringify(allow(["s3:Get*", "sqs:*", "sns:*"]))})
}
`;
    const done = await g.draft({ policy: `${role}#a`, only: ["SQS:*"] });
    expect(done).toMatchObject({ outcome: "opened", removed: ["sqs:*"] });
    expect(JSON.stringify(g.calls)).toContain(
      "no use of anything of `sqs` recorded since 2026-01-02",
    );
  });
});

describe("a draft that stops before anything is written", () => {
  const stops = async (says: string, request = {}): Promise<void> => {
    expect(why(await g.draft(request))).toContain(says);
    expect(tools().filter((t) => t !== "github_files_get")).toEqual([]);
    expect(g.prompts).toEqual([]);
  };

  test("for a policy that is not known, or an entry that is in use", async () => {
    await stops("no policy of this name", { policy: "nope" });
    await stops("s3:getobject is not an unused permission", { only: ["s3:GetObject"] });
    expect(g.calls).toEqual([]);
  });

  test("when the account has no Terraform listed", async () => {
    h.config = { ...h.config, terraform: [{ ...MAPPING, account: "999999999999" }] };
    await stops("no [[access_review.terraform]]");
  });

  test("when the inventory is old", async () => {
    h.now += 3 * DAY_MS;
    await stops("not read whole in the last two days");
  });

  test("when AWS and the file differ", async () => {
    g.files["iam.tf"] = FILE.replace('Resource = "*"', 'Resource = "arn:aws:s3:::x"');
    await stops("do not have the same text");
  });

  test("when a listed file is not there, or GitHub withholds it", async () => {
    g.files["iam.tf"] = undefined;
    await stops("iam.tf is not in the repository");
    g.files["iam.tf"] = null;
    await stops("iam.tf could not be read whole");
  });

  test("when the file is too large to commit", async () => {
    g.files["iam.tf"] = `${FILE}# ${"x".repeat(33 * 1024)}\n`;
    await stops("32 KiB");
  });

  test("when GitHub fails or answers something else", async () => {
    g.replies = { github_files_get: () => failure("404") };
    await stops("GitHub refused to give the listed files");
    g.replies = { github_files_get: () => ({ headSha: "main", files: [] }) };
    await stops("was not understood");
    g.replies = {
      github_files_get: () => {
        throw new Error("down");
      },
    };
    await stops("could not be read; is the GitHub connector set up?");
  });
});

describe("before 30 days, and what is never judged", () => {
  test("says from when it counts", async () => {
    h.db.close();
    await watched(ONE, { [POLICY]: { s3: null, sqs: null } }, 5);
    expect(why(await g.draft())).toBe("nothing counts as unused before 2026-01-31");
    h.use = { [POLICY]: { s3: h.now, sqs: h.now } };
    await h.sync();
    expect(why(await g.draft())).toContain("no permission of this policy is known to be unused");
    h.config = { ...h.config, ignore: [arn("role/*")] };
    expect(why(await g.draft())).toContain("not judged");
  });

  test("two inline policies of one name need their key", async () => {
    h.db.close();
    const inline = { a: allow("sqs:*") };
    await watched({ roles: [{ name: "x", inline }], users: [{ name: "y", inline }] }, {});
    expect(why(await g.draft({ policy: "a" }))).toBe(
      `several policies have this name; say which: ${arn("role/x")}#a, ${arn("user/y")}#a`,
    );
  });
});

describe("a draft that stops on the way", () => {
  test.each([
    ["github.branch.create", null, 2],
    ["github.file.commit", "nimbus/least-privilege-p-0badcafe", 3],
    ["github.pr.create", "nimbus/least-privilege-p-0badcafe", 4],
  ])("a no at %s ends it there and names what is left", async (at, branch) => {
    g.answer = (p) => p.actionType !== at;
    expect(await g.draft()).toMatchObject({ outcome: "stopped", branch, repo: "acme/infra" });
    expect(g.prompts.at(-1)?.actionType).toBe(at);
  });

  test("a branch at another commit is not written to", async () => {
    g.replies = { github_branch_create: () => ({ ok: true, sha: "d".repeat(40) }) };
    const done = await g.draft();
    expect(why(done)).toContain("not at the commit that was read");
    expect(tools()).toEqual(["github_files_get", "github_branch_create"]);
  });

  test("a branch that moved before the commit is not written to, and nobody is asked", async () => {
    g.replies = {
      github_commit_prepare: () => ({
        headSha: "d".repeat(40),
        files: [{ path: "iam.tf", exists: true, mode: "100644", oldContent: FILE }],
      }),
    };
    const done = await g.draft();
    expect(why(done)).toContain("someone changed the new branch before the commit");
    expect(done).toMatchObject({ branch: "nimbus/least-privilege-p-0badcafe" });
    expect(tools().at(-1)).toBe("github_commit_prepare");
    expect(g.prompts.map((p) => p.actionType)).toEqual(["github.branch.create"]);
  });

  test("an error of GitHub says which step failed", async () => {
    g.replies = { github_pr_create: () => failure("GitHub 422: no") };
    const done = await g.draft();
    expect(why(done)).toContain("the pull request failed");
    expect(done).toMatchObject({ branch: "nimbus/least-privilege-p-0badcafe" });
  });

  test("a pull request without a number is still opened", async () => {
    g.replies = { github_pr_create: () => ({}) };
    expect(await g.draft()).toMatchObject({ outcome: "opened", pullRequest: null });
  });
});

describe("limits and places a draft does not go past", () => {
  const nothingWritten = (): void => {
    expect(g.calls.filter((c) => c.tool !== "github_files_get")).toEqual([]);
    expect(g.prompts).toEqual([]);
  };

  test("a GitHub connector that is not on github.com is not even read from", async () => {
    const done = await draftAccess(
      {
        handle: { ...g.handle, githubIsDotcom: async () => false },
        state: readAccessState(h.db),
        config: h.config,
        clientId: "cli-1",
        now: h.now,
        hex: "0badcafe",
      },
      { policy: "p", only: [] },
    );
    expect(why(done)).toContain("drafts go to github.com only");
    expect(g.calls).toEqual([]);
    nothingWritten();
  });

  test("before AWS was ever read there is nothing to draft", async () => {
    const done = await draftAccess(
      {
        handle: g.handle,
        state: undefined,
        config: h.config,
        clientId: "cli-1",
        now: h.now,
        hex: "0badcafe",
      },
      { policy: "p", only: [] },
    );
    expect(done).toEqual({
      outcome: "stopped",
      reason: "AWS has not been read yet",
      repo: null,
      branch: null,
    });
    expect(g.calls).toEqual([]);
  });

  test("a file already over 32 KiB stops it, though the edit would bring it under", async () => {
    const over = 32 * 1024 + 10;
    g.files["iam.tf"] = `${FILE}#${"x".repeat(over - FILE.length - 2)}\n`;
    expect(why(await g.draft())).toContain("iam.tf: commit: the file is over 32 KiB");
    nothingWritten();
  });

  test("a new branch whose commit GitHub does not say is not written to", async () => {
    g.replies = { github_branch_create: () => ({}) };
    const done = await g.draft();
    expect(why(done)).toContain("not at the commit that was read");
    expect(done).toMatchObject({ branch: "nimbus/least-privilege-p-0badcafe" });
    expect(tools()).toEqual(["github_files_get", "github_branch_create"]);
  });
});

describe("the words that go to GitHub", () => {
  test("a branch name stays usable whatever the policy is called", () => {
    expect(draftBranch("+=,.@_", "0badcafe")).toBe("nimbus/least-privilege-policy-0badcafe");
    // The cut at 40 characters falls right after a separator.
    expect(draftBranch(`${"a".repeat(39)}_b`, "0badcafe")).toBe(
      `nimbus/least-privilege-${"a".repeat(39)}-0badcafe`,
    );
  });

  test("an entry from AWS cannot leave its code span or start a line", () => {
    const plan: DraftPlan = {
      name: "p",
      publicName: "p",
      documentHash: "0".repeat(64),
      wanted: { name: "p", holder: undefined },
      entries: [
        {
          statement: 0,
          entry: "sqs:x`\n@team",
          notResource: false,
          hasCondition: false,
          rule: "action",
          lastUsedAt: null,
        },
      ],
      mapping: MAPPING,
      unusedDays: 30,
      unusedSince: Date.UTC(2026, 0, 2),
    };
    expect(draftBody(plan).split("\n")).toContain(
      "- `sqs:x??@team` (statement 1): no use of it recorded since 2026-01-02",
    );
  });
});
