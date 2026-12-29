import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  extractReadmeCliCommands,
  gatedCliDocs,
  readRegisteredCommands,
  validateReadmeCommands,
} from "./readme-cli-commands.ts";

describe("extractReadmeCliCommands", () => {
  test("finds every `nimbus <subcommand>` literal", () => {
    const md = `
Run \`nimbus ask "..."\` to query.
Then \`nimbus connector list\` to verify.
Also: nimbus doctor.
But not "naimbus" or "nimbus_".
    `;
    const found = extractReadmeCliCommands(md);
    expect(found.toSorted((a, b) => a.localeCompare(b))).toEqual(
      ["ask", "connector", "doctor"].sort((a, b) => a.localeCompare(b)),
    );
  });

  test("ignores escaped or partial matches", () => {
    const md = `Use \`gnimbus\` not nimbus. Or \`nimbus\` alone.`;
    const found = extractReadmeCliCommands(md);
    expect(found).toEqual([]);
  });

  // Both cases below were live false positives against the real landing page:
  // its install snippets pushed `nimbus less` and `nimbus install.sh` into the
  // gate, which then demanded they be "registered" as CLI subcommands.
  test("does not read a PATH ending in `nimbus` as the command", () => {
    const md = [
      "curl -fsSL .../nimbus.tar.gz -o /tmp/nimbus.tar.gz",
      "tar -xzf /tmp/nimbus.tar.gz -C /tmp/nimbus",
      "/tmp/nimbus/install.sh",
      "brew install nimbus-agent/tap/nimbus",
      "cd packages/nimbus && ls",
    ].join("\n");
    expect(extractReadmeCliCommands(md)).toEqual([]);
  });

  test("does not let a match span a newline", () => {
    // `\s` would swallow the line break and pair the path with the next line's
    // first word — this is verbatim the shape that produced `nimbus less`.
    const md = "tar -xzf /tmp/nimbus.tar.gz -C /tmp/nimbus\nless /tmp/nimbus/install.sh";
    expect(extractReadmeCliCommands(md)).toEqual([]);
  });

  test("still finds a real invocation on the line after a path", () => {
    const md = "cd /tmp/nimbus\nnimbus doctor";
    expect(extractReadmeCliCommands(md)).toEqual(["doctor"]);
  });

  test("does not read the label a program puts before its own output as a command", () => {
    const md = "A warning prints `[nimbus pre-commit] warn: …` to stderr.";
    expect(extractReadmeCliCommands(md)).toEqual([]);
  });

  test("does not read a web address after the word as a command", () => {
    const md =
      "`scoop bucket add nimbus https://github.com/nimbus-agent/scoop-bucket; scoop install nimbus`";
    expect(extractReadmeCliCommands(md)).toEqual([]);
  });

  test("reads the command in the text of a link", () => {
    expect(extractReadmeCliCommands("see [nimbus tui](./cli/asking.md)")).toEqual(["tui"]);
  });
});

describe("validateReadmeCommands", () => {
  test("returns no errors when all commands are registered", () => {
    const result = validateReadmeCommands(["ask", "doctor"], ["ask", "doctor", "diag"]);
    expect(result.missing).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test("returns missing commands when a README command isn't registered", () => {
    const result = validateReadmeCommands(["ask", "delete-everything"], ["ask", "diag"]);
    expect(result.missing).toEqual(["delete-everything"]);
    expect(result.ok).toBe(false);
  });
});

/**
 * The gate read only `docs/README.md` for as long as it existed, so the CLI
 * reference — with twice as many invocations — was never checked, and it
 * documented `nimbus mcp` when the binary registers `mcp-server`.
 */
describe("gatedCliDocs", () => {
  test("covers the landing page, the index of the CLI reference and its pages", async () => {
    const docs = await gatedCliDocs();
    expect(docs).toContain("docs/README.md");
    expect(docs).toContain("docs/cli-reference.md");
    expect(docs).toContain("docs/cli/pre-commit.md");
    // What stood on the landing page until it was shortened.
    expect(docs).toContain("docs/everyday-use.md");
    expect(docs).toContain("docs/shipped.md");
    expect(docs).toContain("docs/build-from-source.md");
    expect(docs).toContain("docs/examples.md");
    expect(docs).toContain("docs/install.md");
  });

  test("does NOT gate the roadmap, which names unbuilt commands on purpose", async () => {
    expect(await gatedCliDocs()).not.toContain("docs/roadmap.md");
  });

  test("every gated doc's invocations resolve against the live registry", async () => {
    const registered = await readRegisteredCommands();
    expect(registered.length).toBeGreaterThan(0);
    for (const doc of await gatedCliDocs()) {
      const cmds = extractReadmeCliCommands(readFileSync(doc, "utf-8"));
      expect({ doc, commands: cmds.length > 0 }).toEqual({ doc, commands: true });
      expect({ doc, missing: validateReadmeCommands(cmds, registered).missing }).toEqual({
        doc,
        missing: [],
      });
    }
  });
});
