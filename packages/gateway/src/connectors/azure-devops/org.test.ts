import { describe, expect, test } from "bun:test";
import {
  buildAddress,
  buildUrl,
  parseOrg,
  pullRequestAddress,
  pullRequestUrl,
  ticketAddress,
  ticketUrl,
} from "./org.ts";

describe("parseOrg", () => {
  test.each([
    ["acme"],
    ["  acme "],
    ["https://dev.azure.com/acme"],
    ["https://dev.azure.com/acme/"],
    ["https://dev.azure.com/acme/Payments/_boards"],
    ["dev.azure.com/acme"],
    ["https://acme.visualstudio.com"],
    ["https://acme.visualstudio.com/Payments"],
  ])("%s names acme", (raw) => {
    expect(parseOrg(raw)).toEqual({ ok: true, org: "acme" });
  });

  test("keeps the spelling, and takes the longest name there is", () => {
    expect(parseOrg("Acme-Corp")).toEqual({ ok: true, org: "Acme-Corp" });
    expect(parseOrg("a".repeat(50))).toEqual({ ok: true, org: "a".repeat(50) });
  });

  test.each([
    ["https://tfs.example.com/acme"],
    ["https://dev.azure.com.evil.test/acme"],
    ["https://visualstudio.com/acme"],
    ["http://dev.azure.com/acme"],
    ["https://user@dev.azure.com/acme"],
    ["https://dev.azure.com:8443/acme"],
    ["https://a.b.visualstudio.com"],
  ])("%s is another server", (raw) => {
    expect(parseOrg(raw)).toEqual({ ok: false, reason: "server" });
  });

  test.each([
    [""],
    ["-acme"],
    ["acme-"],
    ["a".repeat(51)],
    ["a/b"],
    [".."],
    ["a b"],
    ["https://dev.azure.com/"],
  ])("%p is no organization", (raw) => {
    expect(parseOrg(raw)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("ticketAddress", () => {
  test.each([
    ["https://dev.azure.com/acme/Pay%20Team/_workitems/edit/12", "Pay Team"],
    ["https://dev.azure.com/acme/Payments/_workitems/edit/12/", "Payments"],
    ["https://dev.azure.com/acme/Payments/_workitems/edit/12?view=x#top", "Payments"],
    ["https://DEV.azure.com/ACME/Payments/_workitems/edit/12", "Payments"],
    ["https://acme.visualstudio.com/Payments/_workitems/edit/12", "Payments"],
  ])("%s", (url, project) => {
    expect(ticketAddress(url, "acme")).toEqual({ project, id: 12 });
  });

  test.each([
    ["https://dev.azure.com/other/Payments/_workitems/edit/12"],
    ["https://other.visualstudio.com/Payments/_workitems/edit/12"],
    ["http://dev.azure.com/acme/Payments/_workitems/edit/12"],
    ["https://dev.azure.com:8443/acme/Payments/_workitems/edit/12"],
    ["https://me:pw@dev.azure.com/acme/Payments/_workitems/edit/12"],
    ["https://dev.azure.com.evil.test/acme/Payments/_workitems/edit/12"],
    ["https://dev.azure.com/acme/Payments/_workitems/edit/0"],
    ["https://dev.azure.com/acme/Payments/_workitems/edit/99999999999"],
    ["https://dev.azure.com/acme/Payments/_workitems/edit/12/more"],
    ["https://dev.azure.com/acme/Payments/_workitems"],
    ["https://dev.azure.com/acme/%2E%2E/_workitems/edit/12"],
    ["https://dev.azure.com/acme/a%2Fb/_workitems/edit/12"],
    ["https://dev.azure.com/acme/a%5Cb/_workitems/edit/12"],
    ["https://dev.azure.com/acme/%E0%A4%A/_workitems/edit/12"],
    ["not an address"],
  ])("%s asks for nothing", (url) => {
    expect(ticketAddress(url, "acme")).toBeNull();
  });

  test("without a stored organization there is nothing to ask", () => {
    expect(ticketAddress("https://dev.azure.com/acme/P/_workitems/edit/12", null)).toBeNull();
  });
});

test("a ticket's own address goes back through the parser", () => {
  const url = ticketUrl("acme", "Pay & Team", 7);
  expect(url).toBe("https://dev.azure.com/acme/Pay%20%26%20Team/_workitems/edit/7");
  expect(ticketAddress(url, "acme")).toEqual({ project: "Pay & Team", id: 7 });
});

describe("the address of a pull request", () => {
  const address = pullRequestUrl("acme", "Pay Team", "API", 12);

  test("is the long form, and names the pull request", () => {
    expect(address).toBe("https://dev.azure.com/acme/Pay%20Team/_git/API/pullrequest/12");
    expect(pullRequestAddress(address, "ACME")).toEqual({
      project: "Pay Team",
      repo: "API",
      id: 12,
    });
  });

  test.each([
    [`${address}/`],
    [`${address}?_a=files&path=/a.ts`],
    ["https://acme.visualstudio.com/Pay%20Team/_git/API/pullrequest/12"],
    ["https://acme.visualstudio.com/DefaultCollection/Pay%20Team/_git/API/pullrequest/12"],
  ])("%s names it too", (raw) => {
    expect(pullRequestAddress(raw, "acme")).toEqual({ project: "Pay Team", repo: "API", id: 12 });
  });

  test("without a project, project and repository have the same name", () => {
    expect(pullRequestAddress("https://dev.azure.com/acme/_git/Pay/pullrequest/7", "acme")).toEqual(
      {
        project: "Pay",
        repo: "Pay",
        id: 7,
      },
    );
  });

  test.each([
    ["https://dev.azure.com/other/Pay/_git/API/pullrequest/12"],
    ["http://dev.azure.com/acme/Pay/_git/API/pullrequest/12"],
    ["https://dev.azure.com:8443/acme/Pay/_git/API/pullrequest/12"],
    ["https://me@dev.azure.com/acme/Pay/_git/API/pullrequest/12"],
    ["https://dev.azure.com.evil.test/acme/Pay/_git/API/pullrequest/12"],
    ["https://dev.azure.com/acme/%2e%2e/_git/API/pullrequest/12"],
    ["https://dev.azure.com/acme/Pay/_git/a%2Fb/pullrequest/12"],
    ["https://dev.azure.com/acme/Pay/_git/API/pullrequest/0"],
    ["https://dev.azure.com/acme/Pay/_git/API/pullrequest/12/x"],
    ["https://dev.azure.com/acme/Pay/_git/API/pullrequests"],
    ["https://dev.azure.com/acme/Pay/_workitems/edit/12"],
    ["no address"],
  ])("%s names none", (raw) => {
    expect(pullRequestAddress(raw, "acme")).toBeNull();
  });

  test("nobody signed in: none", () => {
    expect(pullRequestAddress(address, null)).toBeNull();
  });
});

describe("the address of a build", () => {
  const address = buildUrl("acme", "Pay Team", 501);

  test("names the build", () => {
    expect(address).toBe("https://dev.azure.com/acme/Pay%20Team/_build/results?buildId=501");
    expect(buildAddress(address, "ACME")).toEqual({ project: "Pay Team", id: 501 });
  });

  test.each([
    [`${address}&view=logs&j=1`],
    ["https://dev.azure.com/acme/Pay%20Team/_build/results/?view=results&buildId=501"],
    ["https://acme.visualstudio.com/Pay%20Team/_build/results?buildId=501"],
  ])("%s names it too", (raw) => {
    expect(buildAddress(raw, "acme")).toEqual({ project: "Pay Team", id: 501 });
  });

  test.each([
    ["https://dev.azure.com/other/Pay/_build/results?buildId=501"],
    ["https://dev.azure.com/acme/Pay/_build/results"],
    ["https://dev.azure.com/acme/Pay/_build/results?buildId=0"],
    ["https://dev.azure.com/acme/Pay/_build/results?buildId=5x"],
    ["https://dev.azure.com/acme/Pay/_build?definitionId=5"],
    ["https://dev.azure.com/acme/%2e%2e/_build/results?buildId=501"],
    ["no address"],
  ])("%s names none", (raw) => {
    expect(buildAddress(raw, "acme")).toBeNull();
  });
});
