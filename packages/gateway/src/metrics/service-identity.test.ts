import { describe, expect, it } from "bun:test";
import { buildServiceIdentityResolver, resolveServicesByRepoUrn } from "./service-identity.ts";
import { baseConfig, configs } from "./testing/service-identity.test-helpers.ts";

describe("buildServiceIdentityResolver", () => {
  describe("path 1: metadata.nimbus_service_id", () => {
    it("resolves directly when the id names a known service", () => {
      const resolve = buildServiceIdentityResolver(configs(baseConfig()));
      expect(
        resolve({
          service: "deploy-annotate",
          type: "deployment",
          metadata: { nimbus_service_id: "checkout", environment: "prod" },
        }),
      ).toEqual({ kind: "bound", serviceId: "checkout" });
    });

    it("falls through when the id does not name a known service", () => {
      const resolve = buildServiceIdentityResolver(configs(baseConfig()));
      expect(
        resolve({
          service: "deploy-annotate",
          type: "deployment",
          metadata: { nimbus_service_id: "unknown-svc" },
        }),
      ).toEqual({ kind: "unknown" });
    });
  });

  describe("path 2: metadata.pagerduty_service_id", () => {
    it("resolves via the ServiceConfig whose pagerdutyServices contains it", () => {
      const resolve = buildServiceIdentityResolver(
        configs(baseConfig({ serviceId: "checkout", pagerdutyServices: ["PSVC1", "PSVC2"] })),
      );
      expect(
        resolve({
          service: "pagerduty",
          type: "incident",
          metadata: { pagerduty_service_id: "PSVC2" },
        }),
      ).toEqual({ kind: "bound", serviceId: "checkout" });
    });

    it("returns unknown when no ServiceConfig claims the pagerduty service id", () => {
      const resolve = buildServiceIdentityResolver(configs(baseConfig()));
      expect(
        resolve({
          service: "pagerduty",
          type: "incident",
          metadata: { pagerduty_service_id: "PSVC-UNMAPPED" },
        }),
      ).toEqual({ kind: "unknown" });
    });
  });

  describe("path 3: repo-bearing metadata", () => {
    it("resolves a github repo URN via metadata.repo", () => {
      const resolve = buildServiceIdentityResolver(
        configs(
          baseConfig({
            serviceId: "checkout",
            repos: [{ provider: "github", providerId: "acme/checkout" }],
          }),
        ),
      );
      expect(
        resolve({
          service: "github",
          type: "pr",
          metadata: { repo: "acme/checkout" },
        }),
      ).toEqual({ kind: "bound", serviceId: "checkout" });
    });

    it("resolves a gitlab repo URN via metadata.repo, as Vercel and premortem's synthetic row carry it", () => {
      const resolve = buildServiceIdentityResolver(
        configs(
          baseConfig({
            serviceId: "checkout",
            repos: [{ provider: "gitlab", providerId: "group/checkout" }],
          }),
        ),
      );
      expect(
        resolve({
          service: "gitlab",
          type: "pr",
          metadata: { repo: "group/checkout" },
        }),
      ).toEqual({ kind: "bound", serviceId: "checkout" });
    });

    it("a row's own host decides between two repositories of the same name; Vercel names no host", () => {
      const repo = "acme/checkout";
      const resolve = buildServiceIdentityResolver(
        configs(
          baseConfig({ serviceId: "on-github", repos: [{ provider: "github", providerId: repo }] }),
          baseConfig({ serviceId: "on-gitlab", repos: [{ provider: "gitlab", providerId: repo }] }),
        ),
      );
      const bound = (service: string, type: string, extra = {}) =>
        resolve({ service, type, metadata: { repo, ...extra } });
      expect(bound("github", "pr")).toEqual({ kind: "bound", serviceId: "on-github" });
      expect(bound("gitlab", "pr")).toEqual({ kind: "bound", serviceId: "on-gitlab" });
      expect(bound("bitbucket", "pr")).toEqual({ kind: "unknown" });
      expect(bound("vercel", "deployment", { target: "production" }).kind).toBe("bound");
    });

    it("an Azure repository binds rows of Azure DevOps and of no other host", () => {
      const resolve = buildServiceIdentityResolver(
        configs(
          baseConfig({
            serviceId: "pay",
            repos: [{ provider: "azure_devops", providerId: "acme/pay/api" }],
          }),
        ),
      );
      const row = (service: string, repo: string) =>
        resolve({ service, type: "pr", metadata: { repo } });
      expect(row("azure_devops", "acme/pay/api")).toEqual({ kind: "bound", serviceId: "pay" });
      expect(row("azure_devops", "acme/pay/web")).toEqual({ kind: "unknown" });
      expect(row("gitlab", "acme/pay/api")).toEqual({ kind: "unknown" });
    });

    it("never binds a jenkins URN through metadata.jobName (no deployment writer records a job name)", () => {
      const resolve = buildServiceIdentityResolver(
        configs(
          baseConfig({
            serviceId: "checkout",
            repos: [{ provider: "jenkins", providerId: "checkout-pipeline" }],
          }),
        ),
      );
      expect(
        resolve({
          service: "jenkins",
          type: "ci_run",
          metadata: { jobName: "checkout-pipeline" },
        }).kind,
      ).not.toBe("bound");
    });

    it("never matches a circleci URN (no external id in this item shape)", () => {
      const resolve = buildServiceIdentityResolver(
        configs(
          baseConfig({
            serviceId: "checkout",
            repos: [{ provider: "circleci", providerId: "gh/acme/checkout" }],
          }),
        ),
      );
      expect(
        resolve({
          service: "circleci",
          type: "ci_run",
          metadata: {},
        }),
      ).toEqual({ kind: "unknown" });
    });

    it("returns unknown when no repo matches", () => {
      const resolve = buildServiceIdentityResolver(configs(baseConfig()));
      expect(
        resolve({
          service: "github",
          type: "pr",
          metadata: { repo: "acme/some-other-repo" },
        }),
      ).toEqual({ kind: "unknown" });
    });
  });
});

describe("resolveServicesByRepoUrn", () => {
  it("resolves a repo URN to the service that claims it", () => {
    const res = resolveServicesByRepoUrn(configs(baseConfig()), {
      provider: "github",
      providerId: "acme/checkout",
    });
    expect(res.serviceId).toBe("checkout");
    expect(res.candidateServiceIds).toEqual(["checkout"]);
  });

  it("answers null for a URN no config claims", () => {
    const res = resolveServicesByRepoUrn(configs(baseConfig()), {
      provider: "github",
      providerId: "acme/unclaimed",
    });
    expect(res.serviceId).toBeNull();
    expect(res.candidateServiceIds).toEqual([]);
  });

  it("does not match the same providerId under a different provider", () => {
    const res = resolveServicesByRepoUrn(configs(baseConfig()), {
      provider: "gitlab",
      providerId: "acme/checkout",
    });
    expect(res.serviceId).toBeNull();
  });

  // C6: the item-shaped matcher returns false for every circleci URN because its item shape
  // carries no external id. A URN-to-URN query has no such gap — both sides are config
  // vocabulary, parsed by the same parser — so circleci resolves like any other provider.
  it("resolves a circleci URN, which the item-shaped matcher cannot", () => {
    const res = resolveServicesByRepoUrn(
      configs(baseConfig({ repos: [{ provider: "circleci", providerId: "gh/acme/checkout" }] })),
      { provider: "circleci", providerId: "gh/acme/checkout" },
    );
    expect(res.serviceId).toBe("checkout");
  });

  // §5.1: first claimant wins, matching buildServiceIdentityResolver's M-2 rule, and every
  // claimant is disclosed so the caller can tell a sole claim from a contested one.
  it("picks the first claimant by config order and discloses every candidate", () => {
    const shared = { provider: "github", providerId: "acme/shared" } as const;
    const res = resolveServicesByRepoUrn(
      configs(
        baseConfig({ serviceId: "payments", repos: [shared] }),
        baseConfig({ serviceId: "billing", repos: [shared] }),
      ),
      shared,
    );
    expect(res.serviceId).toBe("payments");
    expect(res.candidateServiceIds).toEqual(["payments", "billing"]);
  });

  it("lists a claimant once even when it names the same repo twice", () => {
    const urn = { provider: "github", providerId: "acme/dup" } as const;
    const res = resolveServicesByRepoUrn(
      configs(baseConfig({ serviceId: "dup", repos: [urn, urn] })),
      urn,
    );
    expect(res.candidateServiceIds).toEqual(["dup"]);
  });
});
