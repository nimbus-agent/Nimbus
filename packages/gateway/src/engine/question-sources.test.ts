import { describe, expect, test } from "bun:test";
import { questionSources } from "./question-sources.ts";

const named = (q: string): string | undefined => {
  const s = questionSources(q);
  return s === undefined ? undefined : `${s.strict ? "only" : "first"} ${s.services.join(",")}`;
};

describe("questionSources", () => {
  test.each([
    ["Use only GitLab.", "only gitlab"],
    ["use only the gitlab issues", "only gitlab"],
    ["What is open, GitLab only?", "only gitlab"],
    ["just Jira please, what is open", "only jira"],
    ["nothing but GitHub Actions", "only github_actions"],
    ["What is open on GitLab?", "first gitlab"],
    ["what is new in our jira", "first jira"],
    ["show me mail from Gmail", "first gmail"],
    ["what is in Google Drive about budgets", "first google_drive"],
    ["What is open on GitLab and Jira?", "first gitlab,jira"],
    ["only GitHub, GitLab or Bitbucket", "only github,gitlab,bitbucket"],
    ["what moved from GitHub to GitLab", "first github,gitlab"],
    ["What is open in acme/shop on GitLab? Use only GitLab.", "only gitlab"],
    ["What did we decide in Notion?", "first notion"],
    ["Search exclusively on GitLab", "only gitlab"],
    ["Use GitLab only to find failing pipelines", "only gitlab"],
    ["look in GitLab only for the basket", "only gitlab"],
    ["Which Jira tickets are open?", "first jira"],
    ["which open or in progress Jira tickets are assigned to Dana?", "first jira"],
    ["How many Jira and Linear issues are in progress?", "first jira,linear"],
    ["list my open GitHub pull requests", "first github"],
  ])("%s", (question, expected) => {
    expect(named(question)).toBe(expected);
  });

  test.each([
    "why did the Sentry webhook fail?",
    "GitLab runners are slow",
    "what is not on GitLab?",
    "not only GitLab",
    "don't use GitLab",
    "do not use only GitLab",
    "everything except GitHub",
    "the teams we work with",
    "how we split in teams",
    "from a vantage point",
    'find "only GitLab" in the notes',
    `Find "only GitLab failures in Alice's team" in the notes`,
    `find "${"only GitLab ".repeat(20)}" in the notes`,
    "Do not search exclusively on GitLab",
    "GitLab only for paying users is a bad idea",
    "GitLab only shows failed pipelines",
    "open https://gitlab.com/acme/shop",
    "what is in github/linguist",
    "the file on gitlab.rb",
    "Which Jira tickets mention the basket?",
    "Which Jira ticket is open?",
    "Which pull requests fix the open Jira tickets?",
    "Which open Jira tickets have a GitHub pull request?",
    "Why are Jira tickets still open?",
    "",
  ])("limits nothing: %s", (question) => {
    expect(questionSources(question)).toBeUndefined();
  });

  test("a source that is only the topic stays in the search text", () => {
    expect(questionSources("On GitHub, why did the Sentry webhook fail?")).toEqual({
      services: ["github"],
      labels: ["GitHub"],
      strict: false,
      rest: ", why did the Sentry webhook fail?",
    });
    expect(questionSources("only GitLab, issues that mention Slack")).toMatchObject({
      services: ["gitlab"],
      rest: ", issues that mention Slack",
    });
  });

  test("a strict limit wins over a place, which then stays in the text", () => {
    expect(questionSources("Use only GitLab: what was said in Slack?")).toMatchObject({
      services: ["gitlab"],
      strict: true,
      rest: ": what was said in Slack?",
    });
  });

  test.each([
    ["Search only GitLab for the basket", "for the basket"],
    ["the basket, please check GitLab only", "the basket,"],
    ["Use GitLab only to find failing pipelines", "to find failing pipelines"],
  ])("the verb that asks for the limit goes with it: %s", (question, rest) => {
    expect(questionSources(question)).toMatchObject({ strict: true, rest });
  });

  test("asked for by the kind of item, only the source's name leaves the text", () => {
    expect(questionSources("Which open Jira tickets are Dana's?")?.rest).toBe(
      "Which open tickets are Dana's?",
    );
  });

  test("every mention that set the limit leaves the text, quotes never do", () => {
    expect(
      questionSources('What is "on GitLab" in acme/shop on GitLab? Use only GitLab.')?.rest,
    ).toBe('What is "on GitLab" in acme/shop ? .');
  });
});

// "Monday" is a day of the week: only "monday.com" names the source.
test("a source right before the kind limits a question that names a time", () => {
  for (const [question, service] of [
    ["Which Jira tickets were updated this week?", "jira"],
    ["List GitHub pull requests merged yesterday", "github"],
    ["Show me the newest Jira tickets", "jira"],
    ["What is the last updated Jira ticket?", "jira"],
    ["What was the most recent GitHub pull request?", "github"],
    ["How many Jira tickets were created last month?", "jira"],
  ] as const) {
    expect([question, questionSources(question)?.services]).toEqual([question, [service]]);
  }
  for (const question of [
    "Was the Jira ticket PAY-12 updated this week?",
    "What is the Jira ticket PAY-12 updated today about?",
    "What broke the last Jira ticket?",
    "Which Jira outage started yesterday?",
    "Which monday tickets were updated this week?",
    "Which Jira tickets have a GitHub pull request merged this week?",
    "Which Jira tickets mention payments?",
  ]) {
    expect([question, questionSources(question)]).toEqual([question, undefined]);
  }
});

describe("Azure DevOps", () => {
  test.each([
    "Which Azure DevOps tickets were updated this week?",
    "Which open azure devops tickets are Dana's?",
    "only Azure DevOps",
  ])("%s names Azure DevOps, not Azure", (question) => {
    expect(questionSources(question)?.services).toEqual(["azure_devops"]);
  });
});

describe("monday.com", () => {
  test.each([
    "What is due on Monday?",
    "what changed on monday",
    "Show me what I did from Monday to Friday",
    "Only Monday, please",
    "What happened in Monday's standup?",
  ])("%s names no source", (question) => {
    expect(named(question)).toBeUndefined();
  });

  test.each([
    ["What is open on monday.com?", "first monday"],
    ["only Monday.com", "only monday"],
    ["what is due on Monday in monday.com", "first monday"],
  ])("%s", (question, expected) => {
    expect(named(question)).toBe(expected);
  });
});
