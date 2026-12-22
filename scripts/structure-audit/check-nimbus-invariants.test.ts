import { describe, expect, test } from "bun:test";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../../packages/gateway/src/connectors/connector-secrets-manifest.ts";
import {
  checkSpawnInvariant,
  checkVaultKeyAllowList,
  checkWrapServerSpecInvariant,
  collectDbRunCensus,
  DB_RUN_EXEC_ALLOW_LIST,
  type FileEntry,
  findDirectDbRunExec,
  PLATFORM_VAULT_KEYS,
  VAULT_KEY_ALLOW_LIST,
} from "./check-nimbus-invariants.ts";

describe("D10-wrap-spec — every ServerSpec literal reaches the sandbox (per SITE, not per file)", () => {
  const LM = "packages/gateway/src/connectors/lazy-mesh";
  const spec = '{ ...connectorSpawn("slack"), env: extensionProcessEnv({ TOKEN: t }) }';

  /** The real shape of the file-local alias: a one-line delegation to the wrapper. */
  const DELEGATION =
    "function wrap(s: ServerSpec, id: string, ctx: MeshSpawnContext): ServerSpec {\n" +
    "  return wrapServerSpec(s, manifestForFirstParty(id), ctx.sandboxCwd);\n" +
    "}\n";

  test("accepts a spec wrapped by the file-local `wrap` helper", () => {
    expect(
      checkWrapServerSpecInvariant([
        {
          relPath: `${LM}/connector-spawns.ts`,
          contents: `${DELEGATION}const a = { slack: wrap(${spec}, "slack", ctx) };`,
        },
      ]),
    ).toHaveLength(0);
  });

  test("REJECTS a `wrap` that does not delegate to wrapServerSpec", () => {
    // The alias is earned, not granted by name. Accepting the identifier `wrap` anywhere under
    // lazy-mesh would mean the rule checks how a call is SPELLED, not that the spec reaches the
    // sandbox — so `function wrap(s: ServerSpec) { return s; }` in a new file would make every
    // site in it compliant, past both this rule and the runtime test that delegates to it.
    expect(
      checkWrapServerSpecInvariant([
        {
          relPath: `${LM}/connector-spawns.ts`,
          contents: `function wrap(s: ServerSpec): ServerSpec {\n  return s;\n}\nconst a = { slack: wrap(${spec}, "slack", ctx) };`,
        },
      ]),
    ).toHaveLength(1);
  });

  test("REJECTS the alias in a file that never defines it", () => {
    // An imported or globally-available `wrap` is not the file-local delegation this exempts.
    expect(
      checkWrapServerSpecInvariant([
        { relPath: `${LM}/connector-spawns.ts`, contents: `const a = { slack: wrap(${spec}) };` },
      ]),
    ).toHaveLength(1);
  });

  test("accepts a spec wrapped by wrapServerSpec directly", () => {
    expect(
      checkWrapServerSpecInvariant([
        {
          relPath: `${LM}/mesh.ts`,
          contents: `filesystem: wrapServerSpec(${spec}, manifest, cwd),`,
        },
      ]),
    ).toHaveLength(0);
  });

  test("flags ONE unwrapped site in a file whose other sites are wrapped", () => {
    // The defect this replaces. The rule used to short-circuit on `wrapServerSpec(` appearing
    // ANYWHERE in the file, so a single site could drop the wrapper and stay green — and
    // `connector-spawns.ts` funnels 26 MCPClient spawns through one `wrap` helper, so its
    // `wrapServerSpec(` token survives any per-site removal. Reproduced against the real file:
    // unwrapping one site left 6 `wrapServerSpec(` tokens and the old rule reported clean.
    // Consequence of a miss is not cosmetic: that child runs with a live OAuth token in its env
    // and no landlock/seccomp/seatbelt profile.
    const violations = checkWrapServerSpecInvariant([
      {
        relPath: `${LM}/connector-spawns.ts`,
        contents: `${DELEGATION}const a = { github: wrap(${spec}, "github", ctx) };\nconst b = { slack: ${spec} };`,
      },
    ]);
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(5);
  });

  test("flags a bare spec nested inside `new MCPClient({ servers: { … } })`", () => {
    // The enclosing call is `MCPClient`, not `wrap` — which is precisely the distinction the
    // rule reads. An object literal is not a call boundary, so the walk has to pass through
    // `{ servers: { slack: … } }` to find it.
    expect(
      checkWrapServerSpecInvariant([
        {
          relPath: `${LM}/connector-spawns.ts`,
          contents: `new MCPClient({ id, servers: { slack: ${spec} } });`,
        },
      ]),
    ).toHaveLength(1);
  });

  test("ignores files outside lazy-mesh and the declared exemptions", () => {
    expect(
      checkWrapServerSpecInvariant([
        { relPath: "packages/gateway/src/voice/service.ts", contents: `x: ${spec}` },
        { relPath: `${LM}/wrap-server-spec.ts`, contents: `x: ${spec}` },
        { relPath: `${LM}/slot.ts`, contents: `x: ${spec}` },
      ]),
    ).toHaveLength(0);
  });
});

describe("D10 — checkSpawnInvariant (under connectors/)", () => {
  test("flags `Bun.spawn` not via extensionProcessEnv", () => {
    const violations = checkSpawnInvariant([
      {
        relPath: "packages/gateway/src/connectors/lazy-mesh.ts",
        contents: 'const p = Bun.spawn(["x"], { env: { ...process.env } });',
      },
    ]);
    expect(violations).toHaveLength(1);
  });

  test("accepts spawn that calls extensionProcessEnv", () => {
    const violations = checkSpawnInvariant([
      {
        relPath: "packages/gateway/src/connectors/lazy-mesh.ts",
        contents: 'const p = Bun.spawn(["x"], { env: extensionProcessEnv() });',
      },
    ]);
    expect(violations).toHaveLength(0);
  });

  test("ignores spawn outside connectors/", () => {
    const violations = checkSpawnInvariant([
      {
        relPath: "packages/gateway/src/voice/service.ts",
        contents: 'const p = Bun.spawn(["whisper"], { env: { ...process.env } });',
      },
    ]);
    expect(violations).toHaveLength(0);
  });
});

describe("D11 — checkVaultKeyAllowList", () => {
  const ALLOW_LIST = [
    "packages/gateway/src/connectors/connector-vault.ts",
    "packages/gateway/src/auth/google-access-token.ts",
    "packages/gateway/src/auth/pkce.ts",
  ];

  test("flags vault-key construction outside allow-list", () => {
    const violations = checkVaultKeyAllowList(
      [
        {
          relPath: "packages/gateway/src/connectors/some-other.ts",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: source-text fixture under audit
          contents: "const k = `${service}.oauth`;",
        },
      ],
      ALLOW_LIST,
    );
    expect(violations).toHaveLength(1);
  });

  test("ignores construction in allow-listed files", () => {
    const violations = checkVaultKeyAllowList(
      [
        {
          relPath: "packages/gateway/src/connectors/connector-vault.ts",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: source-text fixture under audit
          contents: "export function k(s: string) { return `${s}.oauth`; }",
        },
      ],
      ALLOW_LIST,
    );
    expect(violations).toHaveLength(0);
  });

  test("ignores vault-key when previous line has audit-ignore-next-line D11-vault-key marker", () => {
    const violations = checkVaultKeyAllowList(
      [
        {
          relPath: "packages/gateway/src/connectors/some-other.ts",
          contents:
            "// audit-ignore-next-line D11-vault-key (manifest entry, not vault-key construction)\n" +
            'const entry = "slack.oauth";',
        },
      ],
      ALLOW_LIST,
    );
    expect(violations).toHaveLength(0);
  });

  test("still flags vault-key when no opt-out marker is on previous line", () => {
    const violations = checkVaultKeyAllowList(
      [
        {
          relPath: "packages/gateway/src/connectors/some-other.ts",
          contents: "// just a regular comment\n" + 'const entry = "slack.oauth";',
        },
      ],
      ALLOW_LIST,
    );
    expect(violations).toHaveLength(1);
  });
});

describe("D11 — VAULT_KEY_ALLOW_LIST is frozen at structural entries", () => {
  test("VAULT_KEY_ALLOW_LIST has exactly 13 entries", () => {
    // 9 → 10: slice 2b adds ONLY `llm/vendor-vault-keys.ts`, which owns the vendor keyspace. The
    // `<vendor>.api_key` when resolving the credential per call. 10 → 11: the toolgen credential
    // store (`toolgen-credentials.ts`) composes the DYNAMIC `toolgen.<toolId>.<hostSlug>` keyspace
    // (D29(c)'s stated bound — a text scan cannot see it, capability confinement is the real
    // defense, and this entry documents the keyspace). 11 → 12: `toolgen-keypair.ts` (I40) holds
    // the STATIC `toolgen.signing.privkey` / `toolgen.signing.pubkey` literals — unlike
    // `toolgen-credentials.ts`'s dynamic per-host keys directly above, the audit's literal scan
    // genuinely sees these, so this entry is real enforcement rather than keyspace documentation.
    // The count is frozen ON PURPOSE — a file gaining permission to construct a vault key is a
    // decision, so it must be made deliberately in a commit that also explains it, never absorbed
    // silently. 12 → 13: `extensions/extension-credentials.ts` composes an extension's own DYNAMIC
    // `ext.<serviceId>.<name>` keyspace (V72 run-grant credentials) — documentation of a keyspace
    // the literal scan cannot see, the same footing as `toolgen-credentials.ts`.
    expect(VAULT_KEY_ALLOW_LIST).toHaveLength(13);
  });
});

describe("platform keyspace — slice 2b cloud vendors", () => {
  test("the four vendor api_key entries are registered", () => {
    // Registration is what keeps the keyspace documented in ONE place. A key an adapter reads
    // but that is absent here is a key nobody can audit.
    //
    // `openai.api_key` is DELIBERATELY REUSED from the embedding runtime rather than minted as a
    // second OpenAI key: same credential, same vendor, and a second key for one vendor invites
    // drift. It is also the sharpest available test of the per-vendor opt-in — an existing
    // embeddings user already has this key present, and `[llm.remote.openai] enabled = false`
    // must still produce zero chat calls.
    // Spread to a widened `string[]`: `PLATFORM_VAULT_KEYS` is `as const`, so `toContain` would
    // otherwise demand one of its own literal members and reject a plain `string`.
    const keys: string[] = [...PLATFORM_VAULT_KEYS];
    for (const k of ["anthropic.api_key", "openai.api_key", "gemini.api_key", "xai.api_key"]) {
      expect(keys).toContain(k);
    }
  });
});

describe("D11 — manifest-derived VAULT_KEY_RE", () => {
  test("matches representative manifest entries", () => {
    const keys = Object.values(CONNECTOR_VAULT_SECRET_KEYS).flat();
    for (const sample of [
      "jira.api_token",
      "aws.access_key_id",
      "bitbucket.app_password",
      "datadog.app_key",
      "iac.enabled",
    ] as const) {
      expect(keys).toContain(sample);
      expect(`vault.set("${sample}", x)`).toMatch(/['"`][a-z0-9_]+\.[a-z0-9_]+['"`]/);
    }
  });

  test("does not match non-manifest literals", () => {
    const keys = Object.values(CONNECTOR_VAULT_SECRET_KEYS).flat();
    expect(keys).not.toContain("console.log");
    expect(keys).not.toContain("path.to.file");
  });
});

describe("D12 — collectDbRunCensus (diagnostic census, allowList = [])", () => {
  test("collects db.run() outside db/write.ts", () => {
    const census = collectDbRunCensus([
      {
        relPath: "packages/gateway/src/something/foo.ts",
        contents: "function bar() {\n  db.run('CREATE TABLE x ...');\n}",
      },
    ]);
    expect(census).toEqual([
      {
        file: "packages/gateway/src/something/foo.ts",
        line: 2,
        function: "bar",
        snippet: "db.run('CREATE TABLE x ...');",
      },
    ]);
  });

  test("also collects db.run() inside db/write.ts (census uses allowList = [])", () => {
    const census = collectDbRunCensus([
      {
        relPath: "packages/gateway/src/db/write.ts",
        contents: "db.run('SELECT 1');",
      },
    ]);
    expect(census).toHaveLength(1);
  });
});

describe("D12 — direct db.run / db.exec outside allow-list", () => {
  test("flags a synthetic file with a bare db.run call", () => {
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/synthetic.ts",
        contents: "function w(db: Database) { db.run('UPDATE t SET n = 1'); }",
      },
    ];
    const hits = findDirectDbRunExec(files);
    expect(hits.length).toBe(1);
    expect(hits[0]?.file).toBe("packages/gateway/src/synthetic.ts");
  });

  test("flags a synthetic file with this.db.exec", () => {
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/synthetic.ts",
        contents: "class S { run() { this.db.exec('CREATE TABLE t (n INT)'); } }",
      },
    ];
    const hits = findDirectDbRunExec(files);
    expect(hits.length).toBe(1);
  });

  test("flags a synthetic file with ctx.db.run", () => {
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/synthetic.ts",
        contents: "function h(ctx: SyncCtx) { ctx.db.run('UPDATE t SET n = 1'); }",
      },
    ];
    const hits = findDirectDbRunExec(files);
    expect(hits.length).toBe(1);
  });

  test("does NOT flag dbRun / dbExec / dbStmtRun calls", () => {
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/synthetic.ts",
        contents: `
          dbRun(db, "UPDATE t SET n = 1");
          dbExec(db, "PRAGMA query_only = ON");
          dbStmtRun(stmt, 1, 2, 3);
        `,
      },
    ];
    const hits = findDirectDbRunExec(files);
    expect(hits.length).toBe(0);
  });

  test("does NOT flag calls in the allow-listed wrapper file", () => {
    const files: FileEntry[] = [
      {
        relPath: "packages/gateway/src/db/write.ts",
        contents: "function dbRun(db: Database, sql: string) { db.run(sql); }",
      },
    ];
    const hits = findDirectDbRunExec(files);
    expect(hits.length).toBe(0);
  });

  test("DB_RUN_EXEC_ALLOW_LIST contains exactly the wrapper file", () => {
    expect([...DB_RUN_EXEC_ALLOW_LIST]).toEqual(["packages/gateway/src/db/write.ts"]);
  });

  // The receiver name is the part that failed open. `\b` cannot match between the `w` and the `D`
  // of `rawDb`, so the old pattern's `db.` was unreachable for every alias — and two DELETEs on
  // the production `data.delete` path sat behind that gap, reported clean, for the life of the
  // rule. Each spelling below is a real one from the tree, not an invented shape.
  test.each([
    [
      "a dotted alias receiver",
      "input.index.rawDb.run(`DELETE FROM item WHERE service = ?`, [s]);",
    ],
    ["a bare alias receiver", "rawDb.run('DELETE FROM item');"],
    ["a capitalised suffix", "const n = myDB.exec('VACUUM');"],
  ])("flags %s", (_label, contents) => {
    expect(
      findDirectDbRunExec([{ relPath: "packages/gateway/src/synthetic.ts", contents }]),
    ).toHaveLength(1);
  });

  test("flags the prepared-statement form, including across a line break", () => {
    // `docs/SECURITY-INVARIANTS.md` has named `stmt.run(` an anti-pattern since I14 was written,
    // and `dbStmtRun` has existed to wrap it, but no rule ever looked for it. The line break is
    // the case that matters: the SQL is what pushes `.run(` onto its own line.
    const hits = findDirectDbRunExec([
      {
        relPath: "packages/gateway/src/synthetic.ts",
        contents: [
          "const rows = this.db",
          "  .query(`UPDATE sync_state SET depth = ? WHERE connector_id = ?`)",
          "  .run(depth, serviceId);",
        ].join("\n"),
      },
    ]);
    expect(hits).toHaveLength(1);
    // Reported at the `.query(` line, which is where a reader has to edit.
    expect(hits[0]?.line).toBe(2);
  });

  test("does NOT flag a read through the same statement shape", () => {
    // `.query(...).get(...)` / `.all(...)` are the overwhelmingly common form in this tree; a rule
    // that flagged them would be reverted within a day, which is its own kind of unenforced.
    const hits = findDirectDbRunExec([
      {
        relPath: "packages/gateway/src/synthetic.ts",
        contents:
          "const r = this.db.query(`SELECT depth FROM sync_state`).get(id);\nconst a = db.query(`SELECT 1`).all();",
      },
    ]);
    expect(hits).toHaveLength(0);
  });

  test("does NOT flag the receivers that dominate `.run(`/`.exec(` in this tree", () => {
    // Surveyed before widening: of 71 `.run(`/`.exec(` sites in production source, the great
    // majority are `RegExp.exec`, plus `AgentCoordinator.run` and `AsyncLocalStorage.run`. If the
    // widened receiver pattern caught any of them the rule would be noise, so this pins the
    // negative side explicitly rather than trusting that it stayed narrow.
    const hits = findDirectDbRunExec([
      {
        relPath: "packages/gateway/src/synthetic.ts",
        contents: [
          "const m = GITHUB_PR_URL_RE.exec(url);",
          "const results = await coordinator.run(tasks);",
          "return await agentRequestContext.run(store, fn);",
          "const outcome = await deps.run(s.tool, s.params);",
          "const parsed = /^(\\d+)$/i.exec(s);",
        ].join("\n"),
      },
    ]);
    expect(hits).toHaveLength(0);
  });

  test("the widened receiver pattern is linear, not quadratic", () => {
    // A correctness test cannot tell linear from catastrophic backtracking, and the widened
    // pattern puts a quantified prefix in front of a required literal — the exact shape that
    // goes quadratic on a long word-character run. This scans every line of every source file,
    // so a pathological line would hang the gate rather than fail it.
    const pathological = `${"a".repeat(40_000)} .run(`;
    const started = performance.now();
    findDirectDbRunExec([{ relPath: "packages/gateway/src/synthetic.ts", contents: pathological }]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
