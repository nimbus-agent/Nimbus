import { describe, expect, test } from "bun:test";
import { deps, freshDb, view } from "./__fixtures__/security-seed.ts";
import { buildSecurityBrief } from "./security-queries.ts";

describe("the security brief and Azure Repos", () => {
  test("a repository in Azure Repos is named as such, not as unreadable or missing", () => {
    const db = freshDb();
    const views = [
      view("pay", ["azure_devops:acme/pay/api", "azure_devops:acme/pay/web"]),
      view("web", ["github:acme/web"]),
    ];
    const about = (input: Parameters<typeof buildSecurityBrief>[1]) =>
      buildSecurityBrief(db, input, deps(views))
        .gaps.map((g) => g.detail)
        .filter((d) => /Azure|<forge>|binds no/.test(d));
    expect(about({ service: "pay" })).toEqual([
      "2 repositories of `pay` are in Azure Repos; scanner findings are not matched to Azure Repos.",
    ]);
    expect(about({})).toEqual([
      "2 catalog repositories are in Azure Repos; scanner findings are not matched to Azure Repos.",
    ]);
    expect(about({ service: "web" })).toEqual([]);
    db.close();
  });
});
