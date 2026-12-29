import { describe, expect, test } from "bun:test";
import {
  ANY_KEY,
  formatUnknownSetting,
  KNOWN_SETTINGS,
  type UnknownSetting,
  unknownSetting,
  unknownSettings,
} from "./known-settings.ts";

const messages = (text: string): string[] => unknownSettings(text).map(formatUnknownSetting);

/** Shaped like a credential, built here so no scanner sees a literal one. */
const TOKEN = `ghp_${"Ab1".repeat(12)}`;

const MALFORMED_AT_START =
  'a line that starts with "[" is not a section header, so the lines under it are not read (at the start of the file)';
const malformedAfter = (header: string): string =>
  `a line that starts with "[" is not a section header, so the lines under it are not read (after ${header})`;

describe("the list", () => {
  test("has one entry per table and bracket form, and is frozen", () => {
    const ids = KNOWN_SETTINGS.map((e) => `${e.array ? "[[" : "["}${e.header}`);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Object.isFrozen(KNOWN_SETTINGS)).toBe(true);
    for (const entry of KNOWN_SETTINGS) {
      expect(Object.isFrozen(entry)).toBe(true);
      if (entry.keys !== ANY_KEY) expect(Object.isFrozen(entry.keys)).toBe(true);
      expect(entry.match !== undefined).toBe(entry.header.endsWith(".*"));
    }
  });
});

describe("messages", () => {
  test("an unknown key, with and without a suggestion", () => {
    expect(messages("[llm]\nnosuchkey = 1\n")).toEqual(['[llm] has no setting "nosuchkey"']);
    expect(messages("[llm]\nlocal_modle = 1\n")).toEqual([
      '[llm] has no setting "local_modle"; did you mean "local_model"?',
    ]);
  });

  test("a yes/no setting with another value, and never the value", () => {
    const say = (setting: string): string =>
      `${setting} takes true or false; what stands there is not read`;
    expect(messages('[llm]\nenforce_air_gap = "yes"\n')).toEqual([say("[llm] enforce_air_gap")]);
    expect(messages(`[llm]\nprefer_local = ${TOKEN}\n`)).toEqual([say("[llm] prefer_local")]);
    expect(messages('[llm]\nprefer_local = "true"\n')).toEqual([say("[llm] prefer_local")]);
    expect(messages("[llm.remote.openai]\nenabled = 1\n")).toEqual([
      say("[llm.remote.openai] enabled"),
    ]);
    expect(messages("[[filesystem.roots]]\ngit_aware = on\n")).toEqual([
      say("[[filesystem.roots]] git_aware"),
    ]);
  });

  test("true and false are read in any case and beside a comment", () => {
    expect(messages("[llm]\nprefer_local = True # yes\nenforce_air_gap=false\n")).toEqual([]);
  });

  test("an unknown key in an array table keeps its brackets", () => {
    expect(messages("[[filesystem.roots]]\npaht = 1\n")).toEqual([
      '[[filesystem.roots]] has no setting "paht"; did you mean "path"?',
    ]);
  });

  test("no suggestion when two names are equally near", () => {
    // `[lam]` is one change from both `[lan]` and `[llm]`.
    expect(messages("[lam]\n")).toEqual(["there is no section [lam]"]);
  });

  test("a short name is suggested at distance 1 only", () => {
    expect(messages("[lm]\na = 1\nb = 2\n")).toEqual([
      "there is no section [lm]; did you mean [llm]?",
    ]);
    expect(messages("[zz]\n")).toEqual(["there is no section [zz]"]);
  });

  test("an unknown table is one result, and none for its keys", () => {
    expect(unknownSettings("[nothing_here]\na = 1\nb = 2\n")).toEqual([
      { kind: "table", header: "nothing_here", isArray: false },
    ]);
  });

  test("a suggestion uses the bracket form of the entry found", () => {
    expect(messages("[filesystem.root]\npath = 1\n")).toEqual([
      "there is no section [filesystem.root]; did you mean [[filesystem.roots]]?",
    ]);
  });

  test("the other bracket form suggests the user's own header", () => {
    expect(messages("[[llm]]\n")).toEqual(["there is no section [[llm]]; did you mean [llm]?"]);
    expect(messages('[[llm.local.fast]]\nmodel = "x"\n')).toEqual([
      "there is no section [[llm.local.fast]]; did you mean [llm.local.fast]?",
    ]);
    expect(messages("[filesystem.roots]\n")).toEqual([
      "there is no section [filesystem.roots]; did you mean [[filesystem.roots]]?",
    ]);
  });

  test("a key above the first header, except the two Nimbus writes itself", () => {
    expect(messages("enabled = true\n[llm]\n")).toEqual([
      '"enabled" stands outside every section, so nothing reads it',
    ]);
    expect(messages('schema_version = 1\nprofile_name = "work"\n')).toEqual([]);
  });

  test("a root key that is not a bare name", () => {
    expect(messages('"a b" = 1\n')).toEqual([
      '"(unreadable name)" stands outside every section, so nothing reads it',
    ]);
  });
});

describe("names the user chooses", () => {
  test("rest: everything after the prefix, dots and quotes included", () => {
    expect(messages('[llm.local.llama3.1]\nmodel = "x"\n')).toEqual([]);
    expect(messages('[posture.target.prod.eu]\nrepos = ["a"]\n')).toEqual([]);
    expect(messages('[ci.service."web:api/x.y"]\nrepos = []\n')).toEqual([]);
    expect(messages("[metrics.dora.a b]\nrepos = []\n")).toEqual([]);
  });

  test("rest: a key of such a table is still judged", () => {
    expect(messages("[llm.local.fast]\nmodle = 1\n")).toEqual([
      '[llm.local.fast] has no setting "modle"; did you mean "model"?',
    ]);
  });

  test("quoted: a name with dots, colons and slashes", () => {
    expect(messages('[hitl.quorum."repo.pr:merge/x"]\napprovers = 2\n')).toEqual([]);
    expect(messages('[federation.preflight."team.a"]\ncommand = "x"\n')).toEqual([]);
  });

  test("quoted: without the quotes the loader skips the table", () => {
    expect(messages("[hitl.quorum.x]\napprovers = 2\n")).toEqual([
      'there is no section [hitl.quorum.x]; did you mean [hitl.quorum."x"]?',
    ]);
    expect(messages("[hitl.quorum.'x']\n")).toEqual([
      `there is no section [hitl.quorum.'x']; did you mean [hitl.quorum."x"]?`,
    ]);
    expect(messages('[hitl.quorum.""]\n')).toEqual(['there is no section [hitl.quorum.""]']);
    expect(messages("[hitl.quorum.'']\n")).toEqual(["there is no section [hitl.quorum.'']"]);
  });

  test("a suggestion made too long by the added quotes is left out", () => {
    const header = `hitl.quorum.${"a".repeat(67)}`;
    expect(header).toHaveLength(79);
    expect(messages(`[${header}]\n`)).toEqual([`there is no section [${header}]`]);
  });

  test("digits: a number, quoted or not", () => {
    expect(
      messages('[monday.boards."123"]\nstatus = "a"\n[monday.boards.45]\ndue = "b"\n'),
    ).toEqual([]);
    expect(messages("[monday.boards.abc]\n")).toEqual(["there is no section [monday.boards.abc]"]);
  });

  test("tables whose keys are the user's own", () => {
    expect(
      messages(
        '[glossary.terms]\nCDR = "x"\n"node.js" = "y"\n[glossary.synonyms]\n"a b" = "CDR"\n' +
          '[security.project_repos]\n"snyk:1" = "github:a/b"\n[[fleet.job]]\nsince_ms = 1\n',
      ),
    ).toEqual([]);
  });

  test("llm.tasks lists its task types", () => {
    expect(messages('[llm.tasks]\nreasoning = "x"\n')).toEqual([]);
    expect(messages('[llm.tasks]\nreasonin = "x"\n')).toEqual([
      '[llm.tasks] has no setting "reasonin"; did you mean "reasoning"?',
    ]);
  });
});

describe("dotted keys", () => {
  test("are judged by their first part where the loader reads TOML", () => {
    expect(messages('[cost]\nauthoritative.aws = "focus"\n')).toEqual([]);
    expect(messages('[cost.bitbucket]\nsize_rates."2x" = 0.02\n')).toEqual([]);
    expect(messages('[[cost.report]]\nscope.service = "a"\n')).toEqual([]);
    expect(messages('[cost]\nauthoritativ.aws = "focus"\n')).toEqual([
      '[cost] has no setting "authoritativ"; did you mean "authoritative"?',
    ]);
  });

  test("a quoted key is read where the loader reads TOML, and nowhere else", () => {
    expect(messages('[supply_chain]\n"registries" = true\n')).toEqual([]);
    expect(messages('[llm]\n"prefer_local" = true\n')).toEqual([
      '[llm] has no setting "(unreadable name)"; did you mean "prefer_local"?',
    ]);
  });

  test("are unknown in every other table", () => {
    expect(messages('[llm]\nlocal_model.x = "a"\n')).toEqual([
      '[llm] has no setting "local_model.x"; did you mean "local_model"?',
    ]);
  });
});

describe("a line that starts with [ and is no header", () => {
  test("says where it stands, and judges nothing under it", () => {
    expect(messages("[telemetry\nnosuch = 1\n")).toEqual([MALFORMED_AT_START]);
    expect(messages("[telemetry]\n[llm\nnosuch = 1\n[llm]\nnosuch = 1\n")).toEqual([
      malformedAfter("[telemetry]"),
      '[llm] has no setting "nosuch"',
    ]);
    expect(unknownSettings("[[cost.rule]]\n[]\n")).toEqual([
      { kind: "malformed", after: { header: "cost.rule", isArray: true } },
    ]);
  });

  test.each([
    `["https://host?token=${TOKEN}", 1]`,
    `[1, "${TOKEN}"]`,
    `[token = "${TOKEN}"]`,
    `["${TOKEN}"]`,
    `[${TOKEN}, 2]`,
  ])("a continuation line of a list is reported without its text: %s", (row) => {
    const text = `[github]\nwatch_repos = [\n${row},\n]\n`;
    expect(messages(text)).toEqual([malformedAfter("[github]")]);
  });
});

describe("open values", () => {
  test("lines inside a list over many lines are not judged", () => {
    const text = `[github]\nwatch_repos = [\n  "https://host?token=${TOKEN}",  # a ] here\n  "a=b",\n]\nnosuch = 1\n`;
    expect(messages(text)).toEqual(['[github] has no setting "nosuch"']);
  });

  test("lines inside an inline table are its fields", () => {
    const text = "[cost.azure]\nexport = {\naccount = 1,\n}\nnosuch = 1\n";
    expect(messages(text)).toEqual(['[cost.azure] has no setting "nosuch"']);
  });

  test("a name = value line ends an unclosed list, and is judged", () => {
    expect(messages('[github]\nwatch_repos = [\n  "a",\nnosuch = 1\n')).toEqual([
      '[github] has no setting "nosuch"',
    ]);
  });

  test("a header ends it", () => {
    expect(messages('[github]\nwatch_repos = [\n  "a",\n[lm]\n')).toEqual([
      "there is no section [lm]; did you mean [llm]?",
    ]);
  });

  test("a bracket inside a string or a comment opens nothing", () => {
    expect(messages('[llm]\nlocal_model = "[" # [\nnosuch = 1\n')).toEqual([
      '[llm] has no setting "nosuch"',
    ]);
    expect(messages("[llm]\nlocal_model = 'C:\\[' \nnosuch = 1\n")).toEqual([
      '[llm] has no setting "nosuch"',
    ]);
  });

  test("lines of a triple-quoted text are not judged", () => {
    const text = `[llm]\nlocal_model = """\n${TOKEN}==\n"""\nnosuch = 1\n`;
    expect(messages(text)).toEqual(['[llm] has no setting "nosuch"']);
  });
});

describe("text over many lines", () => {
  test.each([
    ["an escaped quote does not end it", `dir = """\n\\"""\n${TOKEN} = 1\n"""`],
    ["an escaped quote on its first line does not end it", `dir = """a\\"""\n${TOKEN} = 1\n"""`],
    ["a backslash before ''' is no escape", `dir = '''\n${TOKEN} = 1\n\\'''`],
    ["two more quotes may stand before the end", `dir = """\n${TOKEN} = 1\n"""""`],
    ["a line that looks like a comment ends it", `dir = """\n${TOKEN} = 1\n# """`],
    ["a # and a quote inside it are text", `dir = '''a # b"\n${TOKEN} = 1\n''' # """`],
    ["empty text opens nothing", `dir = """"""`],
  ])("%s", (_name, lines) => {
    expect(messages(`[cost.focus]\n${lines}\nnosuch = 1\n`)).toEqual([
      '[cost.focus] has no setting "nosuch"',
    ]);
  });

  test.each([
    ["on the list's first line", `["""\n${TOKEN} = 1\n]\n"""]`],
    ["on a later line", `[\n"a",\n'''\n${TOKEN} = 1\n]\n''',\n]`],
    ["twice on one line", `["""a""", """\n${TOKEN} = 1\n"""]`],
  ])("inside a list: %s", (_name, value) => {
    expect(messages(`[cost]\ninternal_envs = ${value}\nnosuch = 1\n`)).toEqual([
      '[cost] has no setting "nosuch"',
    ]);
  });

  test("the key in front of it is judged", () => {
    const wrong = '[cost.focus] has no setting "dri"';
    expect(messages('[cost.focus]\ndri = """\n./exports\n"""\n')).toEqual([wrong]);
    expect(messages("[cost.focus]\ndri = '''it\"s\n'''\n")).toEqual([wrong]);
    expect(messages('[cost.focus]\ndri = ["""\na\n"""]\n')).toEqual([wrong]);
  });

  test("a comment in front of it is no key", () => {
    expect(messages('[cost.focus]\ndri # = """\n')).toEqual([]);
  });

  test("a line in it that starts with [ is reported once, without its text", () => {
    const text = `[[fleet.job]]\nprompt = """\n[${TOKEN}]\n[llm]\n"""\nx = 1\n[llm]\nnosuch = 1\n`;
    expect(messages(text)).toEqual([
      malformedAfter("[[fleet.job]]"),
      '[llm] has no setting "nosuch"',
    ]);
  });
});

describe("what is never shown", () => {
  test("a value", () => {
    const text = `tok = "${TOKEN}"\n[llm]\nnosuch = "${TOKEN}"\n[nothing]\na = "${TOKEN}"\n[x = "${TOKEN}"]\n`;
    const all = messages(text).join("\n");
    expect(all).not.toContain(TOKEN);
    expect(all.split("\n")).toHaveLength(4);
  });

  test("a name that is too long or holds a control or format character", () => {
    const long = "a".repeat(81);
    expect(messages(`[${long}]\n`)).toEqual(["there is no section [(unreadable name)]"]);
    expect(messages('[a."\u202E"]\n')).toEqual(["there is no section [(unreadable name)]"]);
    expect(messages(`[llm]\n${long} = 1\n`)).toEqual(['[llm] has no setting "(unreadable name)"']);
    expect(messages('[a."\u202E"]\n[llm\n')).toContain(malformedAfter("[(unreadable name)]"));
  });
});

test("a file with a byte order mark and CRLF lines", () => {
  expect(messages('\uFEFF[llm]\r\nlocal_model = "a" # c\r\n')).toEqual([]);
});

describe("unknownSetting", () => {
  const ask = (header: string, key: string): UnknownSetting | undefined =>
    unknownSetting(header, key);

  test("is silent for a known key, trimmed", () => {
    expect(ask(" llm ", " local_model ")).toBeUndefined();
    expect(ask("glossary.terms", "anything")).toBeUndefined();
  });

  test("an unknown key and an unknown table", () => {
    expect(ask("llm", "nosuch")).toEqual({
      kind: "key",
      header: "llm",
      isArray: false,
      key: "nosuch",
    });
    expect(ask("lm", "x")).toEqual({
      kind: "table",
      header: "lm",
      isArray: false,
      suggestion: { header: "llm", isArray: false },
    });
    expect(ask("fleet.job", "name")?.kind).toBe("table");
  });

  test("a section that would not be a header line", () => {
    expect(ask("a=b", "x")).toEqual({ kind: "table", header: "a=b", isArray: false });
  });
});
