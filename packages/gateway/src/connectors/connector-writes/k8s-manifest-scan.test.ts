// The lexical pre-scan and the printable-character screen of parseK8sManifest, driven through the public parse:
// what a reader that disagrees with js-yaml could be fed is refused, and the quoting forms that are fine are not.
import { describe, expect, test } from "bun:test";

import { K8S_INPUT_REFUSALS } from "./k8s-limits.ts";
import { parseK8sManifest } from "./k8s-manifest.ts";

const HEAD = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cfg\n";

function parse(text: string): ReturnType<typeof parseK8sManifest> {
  return parseK8sManifest(text, "shop");
}

describe("quoted scalars", () => {
  test("a double-quoted value with an escaped quote, and a single-quoted one with a doubled quote, are read", () => {
    const text = `${HEAD}data:\n  a: "say \\"hi\\""\n  b: 'it''s fine'\n`;
    const p = parse(text);
    expect(p.ok).toBe(true);
    expect(p.ok && p.documents[0]?.["data"]).toEqual({ a: 'say "hi"', b: "it's fine" });
  });

  test("a quoted key followed by a mapping indicator is read, a quoted value is not a key", () => {
    expect(parse(`${HEAD}data:\n  "k": v\n  'k2': "v2"\n`).ok).toBe(true);
  });

  test("an unterminated quote is refused as unreadable, in a value or at the start of a line", () => {
    expect(parse(`${HEAD}data:\n  a: "never closed\n`)).toEqual({
      ok: false,
      reason: K8S_INPUT_REFUSALS.manifestUnreadable,
    });
    expect(parse(`${HEAD}data:\n  'also never closed\n`)).toEqual({
      ok: false,
      reason: K8S_INPUT_REFUSALS.manifestUnreadable,
    });
  });

  test("a doubled quote does not close a single-quoted scalar, so the scalar is still unterminated", () => {
    expect(parse(`${HEAD}data:\n  a: 'ends with doubled'' \n`).ok).toBe(false);
  });
});

describe("forms a second reader could disagree on", () => {
  test.each([
    ["an anchor", "a: &x 1"],
    ["an alias", "a: *x"],
    ["a tag", "a: !!str 1"],
    ["a flow mapping", "a: {b: 1}"],
    ["a flow sequence", "a: [1, 2]"],
    ["a merge key", "<<: {}"],
    ["a merge value", "a: <<"],
    ["a line that starts with a colon indicator", ": v"],
  ])("%s is refused", (_name, line) => {
    expect(parse(`${HEAD}data:\n  ${line}\n`).ok).toBe(false);
  });

  test.each([
    ["a directive line", "%YAML 1.2"],
    ["a document end marker", "..."],
    ["a separator with trailing junk", "---junk"],
  ])("%s at column 0 is refused", (_name, line) => {
    expect(parse(`${HEAD}${line}\n`).ok).toBe(false);
  });

  test("a value indicator inside a plain scalar, and a hash that is not a comment, are plain text", () => {
    const p = parse(`${HEAD}data:\n  url: http://host:80/x#frag\n  note: a #real comment\n`);
    expect(p.ok).toBe(true);
    expect(p.ok && p.documents[0]?.["data"]).toEqual({ url: "http://host:80/x#frag", note: "a" });
  });

  test("block scalar content is skipped, so indicator characters inside it are not refused", () => {
    const text = `${HEAD}data:\n  script: |\n    echo {not a flow map} &amp *alias !tag\n  next: v\n`;
    const p = parse(text);
    expect(p.ok).toBe(true);
    expect(p.ok && Object.keys(p.documents[0]?.["data"] as object)).toEqual(["script", "next"]);
  });

  test("a sequence entry's own content is scanned after its dashes", () => {
    expect(parse(`${HEAD}data:\n  list:\n    - - &x 1\n`).ok).toBe(false);
    expect(parse(`${HEAD}data:\n  list:\n    - - plain\n`).ok).toBe(true);
  });
});

describe("printable characters", () => {
  test("an astral character (emoji) in a value is accepted", () => {
    const p = parse(`${HEAD}data:\n  mood: "\u{1F600}"\n`);
    expect(p.ok).toBe(true);
  });

  test("a control character, a lone carriage return and a BOM-style non-character are refused", () => {
    for (const bad of ["\u0007", "a\rb", "\uFEFF", "\uFFFE"]) {
      expect(parse(`${HEAD}data:\n  k: x${bad}y\n`).ok).toBe(false);
    }
  });

  test("CRLF line breaks are accepted", () => {
    expect(parse(HEAD.replaceAll("\n", "\r\n")).ok).toBe(true);
  });
});
