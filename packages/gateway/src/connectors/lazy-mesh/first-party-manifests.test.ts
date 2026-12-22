import { describe, expect, spyOn, test } from "bun:test";

import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { isValidWildcardHost } from "../../platform/sandbox/net-wildcard-hosts.ts";
import {
  FIRST_PARTY_MANIFESTS,
  FIRST_PARTY_WILDCARD_HOSTS,
  manifestForFirstParty,
  manifestRefusals,
  manifestWithExtraNetworkHosts,
  networkEntryFromUrl,
  siteUrlWithScheme,
  storedUrlHosts,
  withInstalledCliTrees,
} from "./first-party-manifests.ts";
import { NONE } from "./testing/first-party-manifests.test-helpers.ts";

describe("manifestForFirstParty", () => {
  test("returns the registered manifest for a known service id", () => {
    const m = manifestForFirstParty("github");
    expect(m.id).toBe("com.nimbus.github");
    expect(m.permissions.network).toContain("api.github.com");
    expect(m.permissions.filesystem.read).toEqual([]);
    expect(m.permissions.filesystem.write).toEqual([]);
  });

  test("returns default-deny under com.nimbus.<id> for an unknown service id", () => {
    const m = manifestForFirstParty("unknown-future-service");
    expect(m.id).toBe("com.nimbus.unknown-future-service");
    expect(m.permissions.network).toEqual([]);
    expect(m.permissions.filesystem.read).toEqual([]);
    expect(m.permissions.filesystem.write).toEqual([]);
  });

  test("filesystem connector has default-deny (paths threaded at spawn time)", () => {
    const m = manifestForFirstParty("filesystem");
    expect(m.permissions.network).toEqual([]);
    expect(m.permissions.filesystem.read).toEqual([]);
  });

  test("user-configured connectors (jenkins/grafana/kubernetes) have empty network", () => {
    expect(manifestForFirstParty("jenkins").permissions.network).toEqual([]);
    expect(manifestForFirstParty("grafana").permissions.network).toEqual([]);
    expect(manifestForFirstParty("kubernetes").permissions.network).toEqual([]);
  });

  test("microsoft bundle shares graph.microsoft.com + login.microsoftonline.com", () => {
    for (const id of ["onedrive", "outlook", "teams"]) {
      const m = manifestForFirstParty(id);
      expect(m.permissions.network).toContain("graph.microsoft.com");
      expect(m.permissions.network).toContain("login.microsoftonline.com");
    }
  });

  test("powerbi manifest declares static hosts login.microsoftonline.com + api.powerbi.com", () => {
    const m = manifestForFirstParty("powerbi");
    expect(m.id).toBe("com.nimbus.powerbi");
    expect(m.permissions.network).toContain("login.microsoftonline.com");
    expect(m.permissions.network).toContain("api.powerbi.com");
    expect(m.permissions.filesystem.read).toEqual([]);
    expect(m.permissions.filesystem.write).toEqual([]);
  });

  test("apple manifest declares the static caldav.icloud.com host (imap/smtp host:port added at spawn)", () => {
    const m = manifestForFirstParty("apple");
    expect(m.id).toBe("com.nimbus.apple");
    expect(m.permissions.network).toContain("caldav.icloud.com");
    // The connector's own extension manifest names these ten partitions. See the manifest note.
    expect(m.permissions.network).toContain("p01-caldav.icloud.com");
    expect(m.permissions.network).toContain("p10-caldav.icloud.com");
    expect(m.permissions.network).toHaveLength(11);
    expect(m.permissions.filesystem.read).toEqual([]);
    expect(m.permissions.filesystem.write).toEqual([]);
    // The non-443 IMAP/SMTP host:port endpoints are folded in at spawn.
    const spawned = manifestWithExtraNetworkHosts(
      "apple",
      ["imap.mail.me.com:993", "smtp.mail.me.com:587"],
      NONE,
    );
    expect(spawned.permissions.network).toContain("caldav.icloud.com");
    expect(spawned.permissions.network).toContain("imap.mail.me.com:993");
    expect(spawned.permissions.network).toContain("smtp.mail.me.com:587");
  });

  test("FIRST_PARTY_MANIFESTS contains the spec's enumerated connectors", () => {
    const expected = [
      "filesystem",
      "github",
      "github_actions",
      "gitlab",
      "bitbucket",
      "slack",
      "discord",
      "linear",
      "jira",
      "notion",
      "confluence",
      "google_drive",
      "gmail",
      "google_photos",
      "google_meet",
      "google_calendar",
      "onedrive",
      "outlook",
      "teams",
      "jenkins",
      "circleci",
      "pagerduty",
      "aws",
      "azure",
      "gcp",
      "iac",
      "grafana",
      "sentry",
      "newrelic",
      "datadog",
      "snyk",
      "kubernetes",
      "obsidian",
      "bitrise",
      "codemagic",
      "testflight",
      "firebase",
      "sonarqube",
      "semgrep",
      "wiz",
      "launchdarkly",
      "flagsmith",
      "unleash",
      "split",
      "argocd",
      "flux",
      "dbt",
      "metabase",
      "snowflake",
      "tableau",
      "looker",
      "superset",
      "databricks",
      "mlflow",
      "vercel",
      "netlify",
      "stripe",
      "mercury",
      "raindrop",
      "intercom",
      "zendesk",
      "lever",
      "greenhouse",
      "pipedrive",
      "stackoverflow",
      "zotero",
      "mendeley",
      "dependencytrack",
      "airflow",
      "prefect",
      "dagster",
      "ramp",
      "zoom",
      "hubspot",
      "miro",
      "canva",
      "figma",
      "powerbi",
      "montecarlo",
      "bigeye",
      "vantage",
    ];
    for (const id of expected) {
      expect(FIRST_PARTY_MANIFESTS[id]).toBeDefined();
    }
  });
});

describe("firstPartyPolicy", () => {
  test("a known service, the default-deny fallback and a run-time merge all carry it", () => {
    expect(manifestForFirstParty("github").firstPartyPolicy).toBe(true);
    expect(manifestForFirstParty("no-such-service").firstPartyPolicy).toBe(true);
    const merged = manifestWithExtraNetworkHosts("jenkins", ["a.example.com"], {
      ownerConfigured: [],
      onDropped: () => {},
    });
    expect(merged.firstPartyPolicy).toBe(true);
    expect(manifestWithExtraNetworkHosts("jenkins", [], NONE).firstPartyPolicy).toBe(true);
  });
});

describe("firstPartyWildcardHosts", () => {
  const aws = (service: string) => [`${service}.*.amazonaws.com`, `${service}.*.amazonaws.com.cn`];

  test("the table is exactly the spec's", () => {
    expect(FIRST_PARTY_WILDCARD_HOSTS).toEqual({
      github_actions: ["*.blob.core.windows.net"],
      onedrive: ["*.sharepoint.com"],
      gcp: ["*-run.googleapis.com"],
      vertex_ai: ["*-aiplatform.googleapis.com"],
      apple: ["p*-caldav.icloud.com"],
      aws: [...aws("ecs"), ...aws("lambda"), ...aws("ec2"), ...aws("sts")],
      athena: [...aws("athena"), ...aws("sts")],
      cloudwatch: [...aws("logs"), ...aws("sts")],
      sagemaker: [...aws("api.sagemaker"), ...aws("sts")],
      iac_aws: [
        ...[
          "ec2",
          "sts",
          "kms",
          "logs",
          "rds",
          "sns",
          "sqs",
          "ssm",
          "ecs",
          "ecr",
          "eks",
          "lambda",
          "dynamodb",
          "autoscaling",
          "elasticloadbalancing",
          "secretsmanager",
          "apigateway",
          "events",
          "cloudwatch",
          "monitoring",
        ].flatMap((x) => aws(x)),
        "*.s3.amazonaws.com",
      ],
      iac_azure: ["*.blob.core.windows.net", "*.vault.azure.net"],
      iac_gcp: ["*.googleapis.com"],
    });
  });

  test("every pattern is valid, and every key is a manifest key", () => {
    for (const [key, patterns] of Object.entries(FIRST_PARTY_WILDCARD_HOSTS)) {
      // `iac_<cloud>` keys are not manifests: they are selected by the clouds the owner granted
      // (`iacWildcardHosts`) and merged into the iac profile's manifest.
      if (!key.startsWith("iac_")) expect(FIRST_PARTY_MANIFESTS[key]).toBeDefined();
      for (const pattern of patterns) expect(isValidWildcardHost(pattern)).toBe(true);
    }
  });

  test("manifestForFirstParty attaches the table's entry under the underscore key", () => {
    expect(manifestForFirstParty("github_actions").firstPartyWildcardHosts).toEqual([
      "*.blob.core.windows.net",
    ]);
    expect(manifestForFirstParty("vertex_ai").firstPartyWildcardHosts).toEqual([
      "*-aiplatform.googleapis.com",
    ]);
    // The hyphenated connector name is not the manifest key, so it reaches no table entry.
    expect("firstPartyWildcardHosts" in manifestForFirstParty("github-actions")).toBe(false);
  });

  test("a run-time merge keeps it", () => {
    const merged = manifestWithExtraNetworkHosts("github_actions", ["a.example.com"], {
      ownerConfigured: [],
      onDropped: () => {},
    });
    expect(merged.firstPartyWildcardHosts).toEqual(["*.blob.core.windows.net"]);
    expect(merged.permissions.network).toContain("a.example.com");
    expect(manifestWithExtraNetworkHosts("onedrive", [], NONE).firstPartyWildcardHosts).toEqual([
      "*.sharepoint.com",
    ]);
  });

  test("a service outside the table has no such field", () => {
    expect("firstPartyWildcardHosts" in manifestForFirstParty("slack")).toBe(false);
    expect("firstPartyWildcardHosts" in manifestForFirstParty("no-such-service")).toBe(false);
  });

  test("the manifest's list is a copy, so a caller cannot edit the table", () => {
    const m = manifestForFirstParty("onedrive");
    (m.firstPartyWildcardHosts as string[]).push("*.evil.example");
    expect(manifestForFirstParty("onedrive").firstPartyWildcardHosts).toEqual(["*.sharepoint.com"]);
  });

  test("permissions.network never holds a wildcard, for any manifest", () => {
    for (const key of Object.keys(FIRST_PARTY_MANIFESTS)) {
      for (const host of manifestForFirstParty(key).permissions.network) {
        expect(host.includes("*")).toBe(false);
      }
    }
  });
});

describe("networkEntryFromUrl", () => {
  test("a bare host when the port is the https default", () => {
    expect(networkEntryFromUrl("https://jenkins.corp")).toBe("jenkins.corp");
    expect(networkEntryFromUrl("https://api.github.com/repos")).toBe("api.github.com");
    expect(networkEntryFromUrl("https://jenkins.corp:443/x")).toBe("jenkins.corp");
  });

  test("keeps a non-443 port", () => {
    expect(networkEntryFromUrl("https://jenkins.corp:8443/x")).toBe("jenkins.corp:8443");
    expect(networkEntryFromUrl("http://jenkins:8080")).toBe("jenkins:8080");
    expect(networkEntryFromUrl("https://grafana.example.com:3000/d/abc")).toBe(
      "grafana.example.com:3000",
    );
    expect(networkEntryFromUrl("http://localhost:9090/api")).toBe("localhost:9090");
  });

  test("plain http with no port is port 80, not a bare host", () => {
    expect(networkEntryFromUrl("http://jenkins")).toBe("jenkins:80");
    expect(networkEntryFromUrl("http://jenkins:80")).toBe("jenkins:80");
  });

  test("lowercases the host and trims whitespace", () => {
    expect(networkEntryFromUrl("https://JENKINS.corp")).toBe("jenkins.corp");
    expect(networkEntryFromUrl("  https://api.github.com  ")).toBe("api.github.com");
  });

  test("returns null for an unparseable URL or an empty host", () => {
    expect(networkEntryFromUrl("not a url")).toBeNull();
    expect(networkEntryFromUrl("")).toBeNull();
    expect(networkEntryFromUrl("http://")).toBeNull();
    expect(networkEntryFromUrl("file:///etc/passwd")).toBeNull();
  });

  test("an IPv6 literal yields no entry (no network is granted for it)", () => {
    expect(networkEntryFromUrl("https://[::1]:8080")).toBeNull();
  });

  test("a trailing dot is the same name as without it", () => {
    expect(networkEntryFromUrl("https://jenkins.corp./")).toBe("jenkins.corp");
    expect(networkEntryFromUrl("https://jenkins.corp.:8080")).toBe("jenkins.corp:8080");
    expect(networkEntryFromUrl("http://jenkins.corp./")).toBe("jenkins.corp:80");
  });
});

describe("storedUrlHosts", () => {
  test("warns by service, never by value, when a non-empty URL yields no entry", () => {
    const warn = spyOn(manifestRefusals, "warn").mockImplementation(() => {});
    try {
      expect(storedUrlHosts("jenkins", "https://[::1]:8080")).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      const fields = warn.mock.calls[0]?.[0];
      expect(fields).toEqual({ serviceId: "jenkins" });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("::1");
    } finally {
      warn.mockRestore();
    }
  });

  test("an empty URL and a good URL stay silent", () => {
    const warn = spyOn(manifestRefusals, "warn").mockImplementation(() => {});
    try {
      expect(storedUrlHosts("jenkins", "")).toEqual([]);
      expect(storedUrlHosts("jenkins", "https://jenkins.corp:8080")).toEqual(["jenkins.corp:8080"]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("withInstalledCliTrees", () => {
  const present = (): boolean => true;
  const absent = (): boolean => false;
  const base = () => FIRST_PARTY_MANIFESTS["azure"] as ExtensionManifest;

  test("adds the tree where it exists on Linux", () => {
    const out = withInstalledCliTrees(base(), "azure", present, "linux");
    expect(out.permissions.filesystem.read).toEqual(["/opt/az"]);
    expect(out.permissions.network).toEqual(base().permissions.network);
  });
  test("adds nothing where it does not, since a missing bind refuses the spawn", () => {
    expect(withInstalledCliTrees(base(), "azure", absent, "linux")).toBe(base());
  });
  test("adds nothing on another system, or for another connector", () => {
    expect(withInstalledCliTrees(base(), "azure", present, "darwin")).toBe(base());
    expect(withInstalledCliTrees(base(), "github", present, "linux")).toBe(base());
  });
});

describe("C3: the Operations alert and flag writes need no new network host (I15, I50)", () => {
  const wildcards = (net: readonly string[]): string[] => net.filter((h) => h.includes("*"));

  test("jira: the static manifest names api.atlassian.com, the configured site adds its own host, no wildcard", () => {
    const base = manifestForFirstParty("jira");
    expect(base.permissions.network).toContain("api.atlassian.com");
    expect(wildcards(base.permissions.network)).toEqual([]);
    expect(base.firstPartyWildcardHosts ?? []).toEqual([]);
    const site = "https://acme.atlassian.net";
    const hosts = storedUrlHosts("jira", siteUrlWithScheme(site));
    const withSite = manifestWithExtraNetworkHosts("jira", hosts, { ownerConfigured: hosts });
    expect(withSite.permissions.network).toContain("api.atlassian.com");
    expect(withSite.permissions.network).toContain("acme.atlassian.net");
    expect(wildcards(withSite.permissions.network)).toEqual([]);
    expect(withSite.firstPartyWildcardHosts ?? []).toEqual([]);
  });

  // The flag connectors' host tests are in flag-manifests.test.ts.
});

describe("google_calendar manifest", () => {
  test("names only the Calendar API host (the connector is handed a ready token)", () => {
    const m = manifestForFirstParty("google_calendar");
    expect(m.id).toBe("com.nimbus.google-calendar");
    expect(m.permissions.network).toEqual(["www.googleapis.com"]);
  });
});

describe("vantage manifest (Phase 10 FO2)", () => {
  test("one fixed vendor host, no wildcard, no owner-configured entry, no filesystem", () => {
    const m = manifestForFirstParty("vantage");
    expect(m.permissions.network).toEqual(["api.vantage.sh"]);
    expect(m.permissions.filesystem).toEqual({ read: [], write: [] });
    expect(m.firstPartyWildcardHosts ?? []).toEqual([]);
    expect(m.ownerConfiguredNetwork ?? []).toEqual([]);
  });
});
