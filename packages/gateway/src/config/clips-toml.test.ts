import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isListedHop,
  loadNimbusClipsFromConfigDir,
  normalisePdfHostEntry,
  parseNimbusTomlClips,
} from "./clips-toml.ts";
import { getLayeredConfig, resetLayeredConfigsForTests } from "./layered-config.ts";

describe("normalisePdfHostEntry", () => {
  test.each([
    ["docs.intranet.example", { host: "docs.intranet.example" }],
    ["Docs.Intranet.Example.", { host: "docs.intranet.example" }],
    ["bücher.example", { host: "xn--bcher-kva.example" }],
    ["wiki.corp.example:8443", { host: "wiki.corp.example", port: 8443 }],
    ["wiki.corp.example:443", { host: "wiki.corp.example", port: 443 }],
    ["10.20.0.5", { host: "10.20.0.5" }],
    ["[fd00::12]", { host: "fd00::12" }],
    ["[fd00::12]:9000", { host: "fd00::12", port: 9000 }],
  ])("accepts %s", (raw, want) => expect(normalisePdfHostEntry(raw)).toEqual(want));

  test.each([
    ["host/path", "has a path, query or fragment"],
    ["host?q", "has a path, query or fragment"],
    ["host#f", "has a path, query or fragment"],
    ["host\\path", "has a path, query or fragment"],
    ["u:p@host", "has userinfo"],
    ["*.corp.example", "has a wildcard"],
    ["", "empty host"],
    ["   ", "empty host"],
    ["[]", "empty host"],
    ["host:99999", "bad port"],
    ["host:0", "bad port"],
    ["host:", "bad port"],
    ["host:abc", "bad port"],
    ["2130706433", "IPv4 literal not in dotted-decimal form"],
    ["0177.0.0.1", "IPv4 literal not in dotted-decimal form"],
    ["0x7f000001", "IPv4 literal not in dotted-decimal form"],
    ["127.1", "IPv4 literal not in dotted-decimal form"],
    ["8.8.8.8", "public IP literal needs no listing"],
    ["[2606:4700::1111]", "public IP literal needs no listing"],
    ["127.0.0.1", "local IP literal can never be listed"],
    ["[::1]", "local IP literal can never be listed"],
    ["169.254.169.254", "local IP literal can never be listed"],
  ])("rejects %s", (raw, reason) => expect(normalisePdfHostEntry(raw)).toEqual({ reject: reason }));
});

function parse(src: string): {
  hosts: ReturnType<typeof parseNimbusTomlClips>["pdfHosts"];
  notes: string[];
  rejects: [string, string][];
} {
  const notes: string[] = [];
  const rejects: [string, string][] = [];
  const cfg = parseNimbusTomlClips(
    src,
    (m) => notes.push(m),
    (e, r) => rejects.push([e, r]),
  );
  return { hosts: cfg.pdfHosts, notes, rejects };
}

describe("[clips] pdf_hosts", () => {
  test("absent section: empty list, no notice", () => {
    const { hosts, notes } = parse('[other]\npdf_hosts = ["docs.intranet.example"]\n');
    expect(hosts).toEqual([]);
    expect(notes).toEqual([]);
  });

  test("good entries are read in order", () => {
    const { hosts, notes } = parse(
      '[clips]\npdf_hosts = ["docs.intranet.example", "wiki.corp.example:8443", "10.20.0.5", "[fd00::12]"]\n',
    );
    expect(hosts).toEqual([
      { host: "docs.intranet.example" },
      { host: "wiki.corp.example", port: 8443 },
      { host: "10.20.0.5" },
      { host: "fd00::12" },
    ]);
    expect(notes).toEqual([]);
  });

  test("one bad entry is dropped, the rest kept, one notice names it and its reason", () => {
    const { hosts, notes, rejects } = parse(
      '[clips]\npdf_hosts = ["docs.intranet.example", "host/path", "10.20.0.5"]\n',
    );
    expect(hosts).toEqual([{ host: "docs.intranet.example" }, { host: "10.20.0.5" }]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("host/path");
    expect(notes[0]).toContain("has a path, query or fragment");
    expect(rejects).toEqual([["host/path", "has a path, query or fragment"]]);
  });

  test("two bad entries share one notice", () => {
    const { notes, rejects } = parse('[clips]\npdf_hosts = ["8.8.8.8", "*.x.example"]\n');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("8.8.8.8");
    expect(notes[0]).toContain("*.x.example");
    expect(rejects).toHaveLength(2);
  });

  test("pdf_hosts = [] is an empty list, not an error", () => {
    const { hosts, notes } = parse("[clips]\npdf_hosts = [ ]\n");
    expect(hosts).toEqual([]);
    expect(notes).toEqual([]);
  });

  test("a malformed list is ignored whole with a notice", () => {
    const { hosts, notes } = parse('[clips]\npdf_hosts = "docs.intranet.example"\n');
    expect(hosts).toEqual([]);
    expect(notes).toEqual([
      "[clips].pdf_hosts must be a list of at most 64 quoted host names; ignoring it",
    ]);
  });

  test("65 entries are ignored whole with a notice naming the 64-entry limit", () => {
    const list = Array.from({ length: 65 }, (_, i) => `"h${i}.intranet.example"`).join(", ");
    const { hosts, notes } = parse(`[clips]\npdf_hosts = [${list}]\n`);
    expect(hosts).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("at most 64");
  });

  test("64 entries are read", () => {
    const list = Array.from({ length: 64 }, (_, i) => `"h${i}.intranet.example"`).join(", ");
    expect(parse(`[clips]\npdf_hosts = [${list}]\n`).hosts).toHaveLength(64);
  });

  test("only the exact [clips] header opens the table", () => {
    expect(parse('[clips.pdf]\npdf_hosts = ["docs.intranet.example"]\n').hosts).toEqual([]);
    expect(parse('[clipsx]\npdf_hosts = ["docs.intranet.example"]\n').hosts).toEqual([]);
    expect(parse('[clips]\n[other]\npdf_hosts = ["docs.intranet.example"]\n').hosts).toEqual([]);
  });

  test("an unknown key is ignored; no sinks does not throw", () => {
    expect(parse("[clips]\nfoo = 1\n").notes).toEqual([]);
    expect(parseNimbusTomlClips('[clips]\npdf_hosts = ["8.8.8.8"]\n').pdfHosts).toEqual([]);
  });
});

describe("loadNimbusClipsFromConfigDir", () => {
  let dir: string;
  beforeEach(() => {
    resetLayeredConfigsForTests();
    dir = mkdtempSync(join(tmpdir(), "nimbus-clips-"));
  });
  afterEach(() => {
    resetLayeredConfigsForTests();
    rmSync(dir, { recursive: true, force: true });
  });
  const write = (text: string): void => writeFileSync(join(dir, "nimbus.toml"), text);

  test("no config file: empty list", () => {
    expect(loadNimbusClipsFromConfigDir(dir).pdfHosts).toEqual([]);
  });

  test("warns once per snapshot version; an edit warns again", () => {
    write('[clips]\npdf_hosts = ["docs.intranet.example", "8.8.8.8", "u@h"]\n');
    const warns: string[] = [];
    const warn = (m: string): void => {
      warns.push(m);
    };
    expect(loadNimbusClipsFromConfigDir(dir, warn).pdfHosts).toEqual([
      { host: "docs.intranet.example" },
    ]);
    loadNimbusClipsFromConfigDir(dir, warn);
    expect(warns).toHaveLength(2);
    expect(warns[0]).toContain("8.8.8.8");
    expect(warns[1]).toContain("has userinfo");

    write('[clips]\npdf_hosts = ["127.0.0.1"]\n');
    loadNimbusClipsFromConfigDir(dir, warn);
    loadNimbusClipsFromConfigDir(dir, warn);
    expect(warns).toHaveLength(3);
    expect(warns[2]).toContain("local IP literal can never be listed");
  });

  test.each([
    ['pdf_hosts = [\n  "wiki.corp.example",\n]', "not closed on the same line"],
    ["pdf_hosts = ['wiki.corp.example']", "double-quoted"],
    [
      `pdf_hosts = [${Array.from({ length: 65 }, (_, i) => `"h${i}.example"`).join(", ")}]`,
      "more than 64",
    ],
  ])("a whole-list rejection warns once per snapshot, saying why (%#)", (line, why) => {
    write(`[clips]\n${line}\n`);
    const warns: string[] = [];
    const warn = (m: string): void => {
      warns.push(m);
    };
    expect(loadNimbusClipsFromConfigDir(dir, warn).pdfHosts).toEqual([]);
    loadNimbusClipsFromConfigDir(dir, warn);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("whole list ignored");
    expect(warns[0]).toContain(why);
  });

  test("rejects are recorded as the section's fallback for config explain", () => {
    write('[clips]\npdf_hosts = ["8.8.8.8", "u@h"]\n');
    loadNimbusClipsFromConfigDir(dir);
    const fallback = getLayeredConfig(dir).sectionFallback("clips");
    expect(fallback).toContain("8.8.8.8");
    expect(fallback).toContain("u@h");
  });
});

describe("isListedHop", () => {
  const hosts = [
    { host: "docs.intranet.example" },
    { host: "wiki.corp.example", port: 8443 },
    { host: "fd00::12" },
  ];
  test.each([
    ["docs.intranet.example", 443, "https:", true],
    ["docs.intranet.example", 8443, "https:", false],
    ["docs.intranet.example", 80, "http:", true],
    ["docs.intranet.example", 443, "http:", false],
    ["wiki.corp.example", 8443, "https:", true],
    ["wiki.corp.example", 443, "https:", false],
    ["a.docs.intranet.example", 443, "https:", false],
    ["intranet.example", 443, "https:", false],
    ["[fd00::12]", 443, "https:", true],
    ["fd00::12", 443, "https:", true],
  ] as const)("%s port %d %s → %p", (host, port, scheme, want) =>
    expect(isListedHop(hosts, host, port, scheme)).toBe(want),
  );
  test("an entry with port 443 does not also allow http on 80", () => {
    const h = [{ host: "x.intranet.example", port: 443 }];
    expect(isListedHop(h, "x.intranet.example", 80, "http:")).toBe(false);
    expect(isListedHop(h, "x.intranet.example", 443, "https:")).toBe(true);
  });
});
