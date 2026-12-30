import { describe, expect, test } from "bun:test";
import { azureRepoName, parseAzureRepoName } from "./azure-repo-name.ts";

describe("the name of an Azure repository", () => {
  test("is in lower case, each part as an address writes it", () => {
    expect(azureRepoName("Acme", "Pay Team", "API")).toBe("acme/pay%20team/api");
    expect(azureRepoName("acme", "Zürich", "100%")).toBe("acme/z%C3%BCrich/100%25");
  });

  test.each([
    ["Acme/Pay Team/API", "acme/pay%20team/api"],
    ["acme/Pay%20Team/api", "acme/pay%20team/api"],
    ["acme/ZÜRICH/api", "acme/z%C3%BCrich/api"],
    ["acme/z%c3%bcrich/api", "acme/z%C3%BCrich/api"],
    ["acme/pay/100%25", "acme/pay/100%25"],
  ])("%s is read the same way", (raw, name) => {
    expect(parseAzureRepoName(raw)).toBe(name);
    expect(parseAzureRepoName(name)).toBe(name);
  });

  test.each([
    ["acme/api"],
    ["acme/pay/_git/api"],
    ["acme//api"],
    ["acme/ /api"],
    ["acme/../api"],
    ["acme/%2e%2e/api"],
    ["acme/pay/a%2Fb"],
    ["acme/pay/100%"],
    ["-acme/pay/api"],
    ["ac me/pay/api"],
  ])("%s is none", (raw) => {
    expect(parseAzureRepoName(raw)).toBeNull();
  });
});
