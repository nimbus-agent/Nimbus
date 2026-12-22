import { describe, expect, test } from "bun:test";
import {
  createRefusalLog,
  type ForwardEntry,
  planForwardEntries,
  sanitiseName,
} from "./net-forward-host.ts";
import { policy } from "./testing/net-forward-host.test-helpers.ts";

function manyHosts(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `h${String(i)}.example.com`);
}

describe("planForwardEntries", () => {
  test("gives each distinct host its own address, so two ports on a host share one", () => {
    const entries = planForwardEntries(
      policy(["a.example.com", "b.example.com:8443", "a.example.com:8080"]),
    );
    expect(entries).toEqual([
      { host: "a.example.com", port: 443, trust: "package", loopbackIp: "127.0.0.2" },
      { host: "b.example.com", port: 8443, trust: "package", loopbackIp: "127.0.0.3" },
      { host: "a.example.com", port: 8080, trust: "package", loopbackIp: "127.0.0.2" },
    ]);
  });

  test("treats case and one trailing dot as the same host, and a repeat as one entry", () => {
    const entries = planForwardEntries(
      policy(["Jenkins.Corp.", "jenkins.corp", "jenkins.corp:443"]),
    );
    expect(entries).toEqual([
      { host: "jenkins.corp", port: 443, trust: "package", loopbackIp: "127.0.0.2" },
    ]);
  });

  test("an underscore name is an ordinary host", () => {
    expect(planForwardEntries(policy(["my_jenkins:8080"]))).toEqual([
      { host: "my_jenkins", port: 8080, trust: "package", loopbackIp: "127.0.0.2" },
    ]);
  });

  test("trust: owner by raw entry, then first-party, then package", () => {
    const entries = planForwardEntries(
      policy(["jenkins:8080", "api.example.com"], {
        ownerConfiguredNetwork: ["jenkins:8080"],
        firstPartyPolicy: true,
      }),
    );
    expect(entries.map((e) => e.trust)).toEqual(["owner", "first-party"]);
    expect(planForwardEntries(policy(["a.example.com"]))[0]?.trust).toBe("package");
  });

  test("a repeat the owner typed makes the entry the owner's, whichever came first", () => {
    const entries = planForwardEntries(
      policy(["jenkins", "jenkins:443"], { ownerConfiguredNetwork: ["jenkins:443"] }),
    );
    expect(entries.map((e) => e.trust)).toEqual(["owner"]);
  });

  test("a protonmail-shaped policy gets trust owner, so its loopback works", () => {
    const entries = planForwardEntries(
      policy(["127.0.0.1:1143"], {
        firstPartyPolicy: true,
        ownerConfiguredNetwork: ["127.0.0.1:1143"],
      }),
    );
    expect(entries).toEqual([
      { host: "127.0.0.1", port: 1143, trust: "owner", loopbackIp: "127.0.0.1" },
    ]);
  });

  test("an IP literal keeps its address and takes none from the range", () => {
    const entries = planForwardEntries(
      policy(["192.168.1.5:8080", "a.example.com", "127.0.0.1:1143"]),
    );
    expect(entries.map((e) => e.loopbackIp)).toEqual(["192.168.1.5", "127.0.0.2", "127.0.0.1"]);
  });

  test("an assigned address never lands on one a literal holds", () => {
    const entries = planForwardEntries(policy(["a.example.com", "127.0.0.2:80", "b.example.com"]));
    expect(entries.map((e) => e.loopbackIp)).toEqual(["127.0.0.3", "127.0.0.2", "127.0.0.4"]);
  });

  test("localhost is assigned an address like any name", () => {
    expect(planForwardEntries(policy(["localhost:1143"]))[0]?.loopbackIp).toBe("127.0.0.2");
  });

  test("a literal 127.0.0.53 throws, however it is spelled", () => {
    expect(() => planForwardEntries(policy(["127.0.0.53"]))).toThrow(/resolver/);
    expect(() => planForwardEntries(policy(["127.0.0.53:53"]))).toThrow(/resolver/);
    expect(() => planForwardEntries(policy(["127.0.0.53."]))).toThrow(/resolver/);
  });

  test("a literal no trust level may reach throws, however it is spelled", () => {
    for (const refused of [
      "0.0.0.0",
      "0.1.2.3",
      "0.0.0.0.",
      "169.254.169.254",
      "192.0.0.1",
      "192.0.2.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ]) {
      expect(() => planForwardEntries(policy([refused]))).toThrow(/no entry may reach/);
      expect(() => planForwardEntries(policy([`${refused}:8080`]))).toThrow(/no entry may reach/);
    }
  });

  test("a loopback, private or public literal is planned, for the trust rules to judge", () => {
    for (const literal of [
      "127.0.0.1",
      "127.0.0.2",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.5",
      "100.64.0.1",
      "8.8.8.8",
    ]) {
      expect(planForwardEntries(policy([literal]))[0]?.loopbackIp).toBe(literal);
    }
  });

  test("never assigns 127.0.0.53, and reaches 127.0.0.254 at exactly 252 hosts", () => {
    const entries = planForwardEntries(policy(manyHosts(252)));
    const ips = entries.map((e) => e.loopbackIp);
    expect(ips).not.toContain("127.0.0.53");
    expect(ips).not.toContain("127.0.0.1");
    expect(new Set(ips).size).toBe(252);
    expect(ips[0]).toBe("127.0.0.2");
    expect(ips.at(-1)).toBe("127.0.0.254");
  });

  test("throws above 252 hosts, and literals count", () => {
    expect(() => planForwardEntries(policy(manyHosts(253)))).toThrow(/252/);
    expect(() => planForwardEntries(policy([...manyHosts(252), "192.168.1.5"]))).toThrow(/252/);
  });

  test("many ports on one host count as one host", () => {
    const ports = Array.from({ length: 300 }, (_, i) => `a.example.com:${String(i + 1)}`);
    expect(new Set(planForwardEntries(policy(ports)).map((e) => e.loopbackIp)).size).toBe(1);
  });

  test("refuses an entry with no usable host or port", () => {
    for (const bad of [
      "[::1]:443",
      "::1",
      ":443",
      "a.example.com:0",
      "a.example.com:x",
      "a.example.com:70000",
    ]) {
      expect(() => planForwardEntries(policy([bad]))).toThrow(/no usable/);
    }
  });

  test("wildcards without firstPartyPolicy throw; an empty list does not", () => {
    expect(() =>
      planForwardEntries(
        policy(["a.example.com"], { firstPartyWildcardHosts: ["*.sharepoint.com"] }),
      ),
    ).toThrow(/first-party/);
    expect(
      planForwardEntries(policy(["a.example.com"], { firstPartyWildcardHosts: [] })),
    ).toHaveLength(1);
  });

  test("a policy with wildcards gets exact entries first, then 48 first-party slots on 443", () => {
    const entries = planForwardEntries(
      policy(["a.example.com:8080"], {
        firstPartyPolicy: true,
        firstPartyWildcardHosts: ["*.sharepoint.com"],
      }),
    );
    expect(entries).toHaveLength(49);
    expect(entries[0]?.host).toBe("a.example.com");
    const slots = entries.slice(1);
    expect(slots.every((e) => e.host === null && e.port === 443 && e.trust === "first-party")).toBe(
      true,
    );
    const ips = entries.map((e) => e.loopbackIp);
    expect(new Set(ips).size).toBe(49);
    expect(ips).not.toContain("127.0.0.53");
  });

  test("slots count against the 252: fewer when fewer are left, none when none are", () => {
    const withHosts = (n: number): ForwardEntry[] =>
      planForwardEntries(
        policy(manyHosts(n), {
          firstPartyPolicy: true,
          firstPartyWildcardHosts: ["*.sharepoint.com"],
        }),
      );
    expect(withHosts(204)).toHaveLength(252);
    expect(withHosts(250)).toHaveLength(252);
    expect(withHosts(252)).toHaveLength(252);
    expect(new Set(withHosts(250).map((e) => e.loopbackIp)).size).toBe(252);
  });

  test("a policy with no network plans nothing", () => {
    expect(planForwardEntries(policy([]))).toEqual([]);
  });
});

describe("createRefusalLog", () => {
  test("logs a name again only once the minute has passed", () => {
    const lines: string[] = [];
    let at = 1000;
    const note = createRefusalLog(
      (l) => lines.push(l),
      () => at,
    );
    note("a.example.com", null, "undeclared name");
    at += 59_999;
    note("a.example.com", null, "undeclared name");
    expect(lines).toHaveLength(1);
    at += 1;
    note("a.example.com", null, "undeclared name");
    expect(lines).toHaveLength(2);
  });

  test("holds at most 1024 names, evicting the oldest", () => {
    const lines: string[] = [];
    const note = createRefusalLog(
      (l) => lines.push(l),
      () => 0,
      Number.POSITIVE_INFINITY,
    );
    for (let i = 0; i < 1024; i += 1) note(`n${String(i)}`, null, "r");
    note("n0", null, "r");
    expect(lines).toHaveLength(1024);
    note("n1024", null, "r");
    expect(lines).toHaveLength(1025);
    note("n0", null, "r");
    expect(lines).toHaveLength(1026);
  });

  test("2000 distinct names: 60 lines and one notice, then logging resumes a minute later", () => {
    const lines: string[] = [];
    let at = 0;
    const note = createRefusalLog(
      (l) => lines.push(l),
      () => at,
    );
    for (let i = 0; i < 2000; i += 1) note(`n${String(i)}`, null, "r");
    expect(lines).toHaveLength(61);
    expect(lines[59]).toBe("net-forward: n59: r");
    expect(lines[60]).toBe("net-forward: further refusals suppressed this minute");
    at += 60_000;
    for (let i = 2000; i < 2100; i += 1) note(`n${String(i)}`, null, "r");
    expect(lines).toHaveLength(61 + 61);
    expect(lines[61]).toBe("net-forward: n2000: r");
    expect(lines.at(-1)).toBe("net-forward: further refusals suppressed this minute");
  });

  test("a name the budget held back was not recorded, so it can log inside its own minute", () => {
    const lines: string[] = [];
    let at = 0;
    const note = createRefusalLog(
      (l) => lines.push(l),
      () => at,
    );
    for (let i = 0; i < 60; i += 1) note(`n${String(i)}`, null, "r");
    at = 59_000;
    note("held-back", null, "r");
    expect(lines.at(-1)).toBe("net-forward: further refusals suppressed this minute");
    at = 60_000;
    note("held-back", null, "r");
    expect(lines.at(-1)).toBe("net-forward: held-back: r");
  });

  test("a repeat inside a name's minute spends none of the budget", () => {
    const lines: string[] = [];
    const note = createRefusalLog(
      (l) => lines.push(l),
      () => 0,
    );
    for (let i = 0; i < 1000; i += 1) note("same", null, "r");
    for (let i = 0; i < 59; i += 1) note(`n${String(i)}`, null, "r");
    expect(lines).toHaveLength(60);
    expect(lines.join("\n")).not.toContain("suppressed");
  });

  test("a line holds the name, the port and the reason", () => {
    const lines: string[] = [];
    const note = createRefusalLog(
      (l) => lines.push(l),
      () => 0,
    );
    note("a.example.com", 8443, "refused address");
    expect(lines).toEqual(["net-forward: a.example.com:8443: refused address"]);
  });
});

describe("sanitiseName", () => {
  test("keeps the DNS alphabet, replaces the rest and caps the length", () => {
    expect(sanitiseName("a\nb\u0000c")).toBe("a?b?c");
    expect(sanitiseName("Api.Example-1_x.org")).toBe("Api.Example-1_x.org");
    expect(sanitiseName("x".repeat(300))).toHaveLength(255);
  });
});
