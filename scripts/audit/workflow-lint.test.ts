import { describe, expect, it } from "bun:test";

import {
  appTokensWithoutPermissions,
  bashRunBodies,
  findColumnZeroEscapes,
  jobsWithoutTimeout,
  lintWorkflow,
  TOP_LEVEL_KEYS,
} from "./workflow-lint.ts";

const CLEAN = `name: demo
on:
  pull_request:
jobs:
  build:
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    steps:
      - name: Say hi
        shell: bash
        run: |
          set -euo pipefail
          echo "hi"
`;

describe("findColumnZeroEscapes", () => {
  it("accepts a well-formed workflow", () => {
    expect(findColumnZeroEscapes(CLEAN)).toEqual([]);
  });

  it("flags a heredoc body that starts at column 0 inside a run block", () => {
    // The exact shape that silently invalidated install-smoke.yml: GitHub
    // recorded a run with ZERO jobs and a failure conclusion, and js-yaml
    // parsed it without complaint.
    const broken = `name: demo
on:
  pull_request:
jobs:
  build:
    runs-on: ubuntu-24.04
    steps:
      - shell: bash
        run: |
          cat > f <<'EOF'
[keyring]
display-name=login
EOF
          echo done
`;
    const found = findColumnZeroEscapes(broken);
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]?.content).toBe("[keyring]");
  });

  it("allows every documented top-level key at column 0", () => {
    const text = TOP_LEVEL_KEYS.map((k) => `${k}: x`).join("\n");
    expect(findColumnZeroEscapes(text)).toEqual([]);
  });

  it("ignores blank lines", () => {
    expect(findColumnZeroEscapes("name: a\n\n\non: b\n")).toEqual([]);
  });

  it("ignores column-0 comments", () => {
    // 13 of this repo's workflows open with a column-0 comment block — 156
    // such lines in total. Treating them as escapes would fail the gate
    // instantly on a completely valid tree.
    const text = `# SPDX-License-Identifier: AGPL-3.0
# A leading rationale comment.
name: demo
on: push
`;
    expect(findColumnZeroEscapes(text)).toEqual([]);
  });

  it("ignores YAML document markers", () => {
    expect(findColumnZeroEscapes("---\nname: a\non: push\n...\n")).toEqual([]);
  });

  it("still flags a real escape that follows a comment block", () => {
    const text = `# leading comment
name: demo
on: push
jobs:
  b:
    steps:
      - run: |
          cat <<'EOF'
[oops]
EOF
`;
    const found = findColumnZeroEscapes(text);
    expect(found.map((f) => f.content)).toContain("[oops]");
  });
});

describe("bashRunBodies", () => {
  it("returns bodies for explicit bash steps", () => {
    const bodies = bashRunBodies(CLEAN);
    expect(bodies.length).toBe(1);
    expect(bodies[0]?.script).toContain('echo "hi"');
    expect(bodies[0]?.step).toBe("Say hi");
  });

  it("skips pwsh steps", () => {
    const text = `name: d
on: push
jobs:
  b:
    runs-on: windows-2022
    steps:
      - shell: pwsh
        run: Write-Host "x"
`;
    expect(bashRunBodies(text)).toEqual([]);
  });

  it("honours a job-level defaults.run.shell of pwsh", () => {
    const text = `name: d
on: push
jobs:
  b:
    runs-on: windows-2022
    defaults:
      run:
        shell: pwsh
    steps:
      - run: Write-Host "x"
`;
    expect(bashRunBodies(text)).toEqual([]);
  });

  it("treats a step with no shell as bash", () => {
    const text = `name: d
on: push
jobs:
  b:
    runs-on: ubuntu-24.04
    steps:
      - run: echo hi
`;
    expect(bashRunBodies(text).length).toBe(1);
  });
});

describe("jobsWithoutTimeout", () => {
  it("accepts a job that declares timeout-minutes", () => {
    expect(jobsWithoutTimeout(CLEAN)).toEqual([]);
  });

  it("flags a job with steps and no timeout-minutes", () => {
    const text = `name: demo
on:
  pull_request:
jobs:
  capped:
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
      - run: echo hi
  uncapped:
    runs-on: ubuntu-24.04
    steps:
      - run: echo hi
`;
    expect(jobsWithoutTimeout(text)).toEqual(["uncapped"]);
  });

  it("skips a reusable-workflow caller, which cannot carry timeout-minutes", () => {
    // GitHub rejects `timeout-minutes` on a `uses:` job outright — the cap
    // belongs on the jobs inside the called workflow, which this gate sees
    // when it lints that file.
    const text = `name: demo
on:
  pull_request:
jobs:
  call:
    uses: ./.github/workflows/_structure.yml
`;
    expect(jobsWithoutTimeout(text)).toEqual([]);
  });

  it("returns nothing for unparsable YAML rather than piling onto the parse error", () => {
    expect(jobsWithoutTimeout("name: [unclosed\n")).toEqual([]);
  });

  it("returns nothing when the file has no jobs block", () => {
    expect(jobsWithoutTimeout("name: demo\non: push\n")).toEqual([]);
  });
});

describe("appTokensWithoutPermissions", () => {
  const minting = (inputs: string, name = "      - name: Mint token\n        uses:"): string =>
    `name: demo
on: push
jobs:
  build:
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    steps:
${name} actions/create-github-app-token@0123abcd
        with:
          private-key: \${{ secrets.SOME_APP_PRIVATE_KEY }}
${inputs}`;

  it("flags a token that would carry every permission of its app", () => {
    // `cla.yml` was like this until 2026-12-28, on a workflow that any outsider's pull request starts.
    const text = minting("          client-id: x\n          repositories: a,b\n");
    expect(appTokensWithoutPermissions(text)).toEqual([{ job: "build", step: "Mint token" }]);
    expect(lintWorkflow("w.yml", text).join("\n")).toContain("`permission-*`");
  });

  it("names a step without a name by its place", () => {
    const text = minting("          client-id: x\n", "      - run: 'true'\n      - uses:");
    expect(appTokensWithoutPermissions(text)).toEqual([{ job: "build", step: "step #2" }]);
  });

  it("flags a step with no inputs at all", () => {
    const text = CLEAN.replace(
      / {6}- name: Say hi[\s\S]*/,
      "      - uses: actions/create-github-app-token@0123abcd\n",
    );
    expect(appTokensWithoutPermissions(text)).toHaveLength(1);
  });

  it("accepts a token whose permissions are named", () => {
    const text = minting("          client-id: x\n          permission-contents: write\n");
    expect(appTokensWithoutPermissions(text)).toEqual([]);
  });

  it("accepts the auditor app, which can only read, and no other app", () => {
    const client = (secret: string): string =>
      minting(`          client-id: \${{ secrets.${secret} }}\n`);
    expect(appTokensWithoutPermissions(client("SECRET_AUDITOR_CLIENT_ID"))).toEqual([]);
    expect(appTokensWithoutPermissions(client("CLA_BOT_CLIENT_ID"))).toHaveLength(1);
  });

  it("does not look at other actions, and reads nothing from a file that is no workflow", () => {
    const other = minting("          client-id: x\n").replace(
      "create-github-app-token",
      "checkout",
    );
    expect(other).toContain("uses: actions/checkout@");
    expect(appTokensWithoutPermissions(other)).toEqual([]);
    expect(appTokensWithoutPermissions(CLEAN)).toEqual([]);
    expect(appTokensWithoutPermissions("a: b: c:\n  - nope")).toEqual([]);
  });
});

describe("lintWorkflow", () => {
  it("reports nothing for a clean file", () => {
    expect(lintWorkflow("a.yml", CLEAN, () => null)).toEqual([]);
  });

  it("reports a job that would inherit the 360-minute default", () => {
    const text = `name: demo
on:
  pull_request:
jobs:
  uncapped:
    runs-on: ubuntu-24.04
    steps:
      - run: echo hi
`;
    const findings = lintWorkflow("a.yml", text, () => null);
    expect(findings.length).toBe(1);
    expect(findings[0]).toContain("uncapped");
    expect(findings[0]).toContain("timeout-minutes");
  });

  it("reports unparsable YAML", () => {
    const findings = lintWorkflow("a.yml", "name: [unclosed\n", () => null);
    expect(findings.length).toBe(1);
    expect(findings[0]).toContain("could not be parsed");
  });

  it("reports a bash body that fails the syntax checker", () => {
    const findings = lintWorkflow("a.yml", CLEAN, () => "line 2: syntax error");
    expect(findings.length).toBe(1);
    expect(findings[0]).toContain("syntax error");
    expect(findings[0]).toContain("Say hi");
  });

  it("passes each bash body to the checker exactly once", () => {
    const seen: string[] = [];
    lintWorkflow("a.yml", CLEAN, (s) => {
      seen.push(s);
      return null;
    });
    expect(seen.length).toBe(1);
  });

  it("skips the shell check when no checker is supplied", () => {
    expect(lintWorkflow("a.yml", CLEAN)).toEqual([]);
  });
});
