import { describe, expect, test } from "bun:test";

import {
  canonicalIp,
  defanged,
  emailsIn,
  IndicatorTally,
  indicatorsIn,
} from "./security-incident-indicators.ts";

const HASH = "a1".repeat(32);
const found = (text: string): string[] => indicatorsIn(text).map((i) => `${i.kind} ${i.value}`);

describe("the indicators in a text", () => {
  test.each<[string, string[]]>([
    ["from 8.8.4.4, then (1.1.1.1).", ["ip 8.8.4.4", "ip 1.1.1.1"]],
    ["written 8[.]8[.]4[.]4", ["ip 8.8.4.4"]],
    ["see 2001:4860:4860:0:0:0:0:8888", ["ip 2001:4860:4860::8888"]],
    ["from 2001:db8::1: denied, 2001:db8::", ["ip 2001:db8::1", "ip 2001:db8::"]],
    ["ip:2001:db8::1 src_ip:2001:db8::2.", ["ip 2001:db8::1", "ip 2001:db8::2"]],
    ["mapped ::ffff:203.0.113.9", ["ip 203.0.113.9"]],
    ["hxxps://evil[.]example/a?b=1.", ["url https://evil.example/a?b=1"]],
    ["http://1.1.1.1:8080/x", ["url http://1.1.1.1:8080/x", "ip 1.1.1.1"]],
    ["http://[2606:4700::1111]/", ["url http://[2606:4700::1111]/", "ip 2606:4700::1111"]],
    ["https://dana:pw@evil.example/", ["url https://evil.example/"]],
    [HASH.toUpperCase(), [`sha256 ${HASH}`]],
  ])("%s", (text, wanted) => {
    expect(found(text)).toEqual(wanted);
  });

  test.each([
    "version 1.2.3.4.5",
    "v1.2.3.4",
    "999.1.1.1",
    "std::vector and a::b at 10:30",
    "commit da39a3ee5e6b4b0d3255bfef95601890afd80709",
    "evil.example and setup.exe",
    `${HASH}0`,
    "http://",
    `https://evil.example/${"x".repeat(2048)}`,
  ])("nothing in: %s", (text) => {
    expect(found(text)).toEqual([]);
  });

  test("a long text without spaces is read in well under a second", () => {
    const start = performance.now();
    for (const piece of ["1.", "a:", "http://", "a@", "0"]) indicatorsIn(piece.repeat(50_000));
    emailsIn("a.".repeat(50_000));
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

test.each<[string, string]>([
  ["http://evil.example/x.,;:!?", "http://evil.example/x"],
  ["http://evil.example/a.b!c?d=1:2", "http://evil.example/a.b!c?d=1:2"],
  ["http://evil.example/x?!...", "http://evil.example/x"],
  ["http://evil.example/x-_/", "http://evil.example/x-_/"],
])("only the marks at the end of a link are the sentence's: %s", (text, wanted) => {
  expect(found(text)).toEqual([`url ${wanted}`]);
});

test("a link with a long run of marks inside it is read without backtracking", () => {
  const start = performance.now();
  indicatorsIn(`http://evil.example/${".".repeat(200_000)}x`);
  expect(performance.now() - start).toBeLessThan(5000);
});

test("e-mail addresses are found in any case", () => {
  expect([...emailsIn("Dana.K@Acme.example, 'o'brien@acme.example' and x@y")]).toEqual([
    "dana.k@acme.example",
    "o'brien@acme.example",
  ]);
});

test("an address that is not one stays as it is", () => {
  expect(canonicalIp("fe80::1%eth0")).toBe("fe80::1%eth0");
});

test("sightings are counted, the most often seen first, internal addresses apart", () => {
  const tally = new IndicatorTally();
  tally.add({ kind: "ip", value: "10.0.0.1" }, "wiz");
  tally.add({ kind: "ip", value: "1.1.1.1" }, "wiz");
  tally.add({ kind: "ip", value: "8.8.8.8" }, "wiz");
  tally.add({ kind: "ip", value: "8.8.8.8" }, "okta");
  expect(tally.split()).toEqual({
    external: [
      { kind: "ip", value: "8.8.8.8", count: 2, seenIn: ["okta", "wiz"] },
      { kind: "ip", value: "1.1.1.1", count: 1, seenIn: ["wiz"] },
    ],
    internal: [{ kind: "ip", value: "10.0.0.1", count: 1, seenIn: ["wiz"] }],
  });
});

test.each([
  ["ip", "1.1.1.1", "1[.]1[.]1[.]1"],
  ["ip", "2606:4700::1", "2606[:]4700::1"],
  ["sha256", HASH, HASH],
  ["url", "https://a.evil.example/x.exe?y=1#z", "hxxps://a[.]evil[.]example/x.exe?y=1#z"],
  [
    "url",
    "https://evil.example/r?u=https://b.example/",
    "hxxps://evil[.]example/r?u=hxxps://b.example/",
  ],
  ["url", "http://localhost:80a/", ""],
  ["url", "http://intranet:8080/", "hxxp://intranet[:]8080/"],
] as const)("defanged %s %s", (kind, value, wanted) => {
  if (wanted === "") expect(() => defanged({ kind, value })).toThrow();
  else expect(defanged({ kind, value })).toBe(wanted);
});
