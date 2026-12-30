import { describe, expect, test } from "bun:test";
import { askedAssigneeList } from "./asked-assignee.ts";

const who = (question: string) => askedAssigneeList(question)?.assignee;
const person = (name: string) => ({ who: "person", name }) as const;

describe("whose tickets a question asks for", () => {
  test.each([
    ["Which open Jira tickets are assigned to Dana?", person("Dana")],
    ["Which Jira tickets are assigned to Dana Levi", person("Dana Levi")],
    ["what is assigned to dana in Jira?", person("dana")],
    ["Show me the tickets assigned to Dana on Linear, please", person("Dana")],
    ["In Jira, list tickets assigned to Dana Levi please", person("Dana Levi")],
    ["which Jira tickets are assigned to José Núñez?", person("José Núñez")],
    ["Which Jira tickets are assigned to Anya?", person("Anya")],
    ["Which Jira tickets are assigned to Somerset Hall?", person("Somerset Hall")],
    ["Which Jira tickets are assigned to me?", { who: "me" }],
    ["Which Jira tickets are assigned to myself right now?", { who: "me" }],
    ["Which Jira tickets are unassigned?", { who: "nobody" }],
    ["Which tickets in Linear are assigned to nobody?", { who: "nobody" }],
    ["Which tickets in Jira are assigned to no one?", { who: "nobody" }],
    ["Which Jira tickets are not assigned to anyone?", { who: "nobody" }],
    ["Which Jira tickets are assigned to Dana and Kim?", { who: "several" }],
    ["Which Jira tickets are assigned to me and Dana?", { who: "several" }],
    ["Which Jira tickets are assigned to me and open?", { who: "me" }],
    ["Which Jira tickets are assigned to Dana and are still open?", person("Dana")],
    ["Which Jira tickets are assigned to Dana O'Brien?", person("Dana O'Brien")],
    ["Use only Jira: which tickets are assigned to Dana?", person("Dana")],
    ["Which tickets assigned to Dana are there in Jira right now?", person("Dana")],
    ["Which Jira tickets are assigned to Dana or unassigned?", { who: "several" }],
  ])("%s", (question, assignee) => {
    expect(who(question)).toEqual(assignee as never);
  });

  test.each([
    ["no source", "Which tickets are assigned to Dana?"],
    ["a team", "Which Jira tickets are assigned to the backend team?"],
    ["a team by its name", "Which Jira tickets are assigned to Team Rocket?"],
    ["nobody named", "Who is the Jira ticket assigned to?"],
    ["somebody unnamed", "Which Jira tickets are assigned to someone else?"],
    ["anyone", "Which Jira tickets are assigned to anyone?"],
    ["turned round", "Which Jira tickets are not assigned to Dana?"],
    ["turned round without a name", "Which Jira tickets aren't unassigned?"],
    ["a time", "Which Jira tickets assigned to Dana were resolved last week?"],
    ["a due date", "Which Jira tickets assigned to me are overdue?"],
    ["a state left out", "Which Jira tickets assigned to Dana are not closed?"],
    ["another kind", "Which Jira pull requests are assigned to Dana?"],
    ["a quoted text", 'Which Jira tickets mention "assigned to Dana"?'],
    ["a topic before", "Which Jira tickets about payments are assigned to Dana?"],
    ["a topic after", "Which Jira tickets are assigned to Dana about payments?"],
    ["a kind", "Which P1 Jira tickets are assigned to me?"],
    ["another form", "What are Dana's Jira tickets?"],
  ])("not %s", (_what, question) => {
    expect(askedAssigneeList(question)).toBeUndefined();
  });

  test("the state: open unless another is named, none when two are", () => {
    const state = (q: string) => askedAssigneeList(q)?.state;
    expect(state("Which Jira tickets are assigned to Dana?")).toBe("open");
    expect(state("Which closed Jira tickets are assigned to Dana?")).toBe("closed");
    expect(state("Which in progress Jira tickets are assigned to Dana?")).toBe("in progress");
    const both = askedAssigneeList("Which open or closed Jira tickets are assigned to Dana?");
    expect(both).toMatchObject({ assignee: person("Dana") });
    expect(both?.state).toBeUndefined();
  });

  test("the state after the person counts too", () => {
    const asked = askedAssigneeList("Which Jira tickets are assigned to me and in progress?");
    expect(asked).toMatchObject({ assignee: { who: "me" }, state: "in progress" });
  });

  test("a source the question leaves out is not listed", () => {
    const asked = askedAssigneeList("Not in Linear: which Jira tickets are assigned to Dana?");
    expect(asked).toMatchObject({ services: ["jira"], labels: ["Jira"] });
  });

  test("every source it names", () => {
    expect(askedAssigneeList("Which Jira and Linear tickets are assigned to Dana?")).toMatchObject({
      services: ["jira", "linear"],
      labels: ["Jira", "Linear"],
    });
  });
});
