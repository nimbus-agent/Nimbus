import { describe, expect, test } from "bun:test";
import { parseOrg, ticketAddress, ticketUrl } from "./org.ts";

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
