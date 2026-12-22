// dependency-cruiser config for the B3 structure audit.
// Encodes D1 (forbidden cross-package imports), D2 (cycles within a workspace),
// D3 (PAL leakage). Run via `bun run audit:boundaries`, i.e.
// `scripts/structure-audit/check-boundaries.ts`. Do not run `depcruise` on it directly:
// dependency-cruiser needs `typescript` <7, and only the wrapper's preload guarantees it
// one. A bare run can skip every .ts file and still report "no dependency violations".
// The wrapper also FAILS on a rule here whose from/to path matches no cruised module, so a
// rule cannot outlive the code it governs. `mcp-connectors-only-import-sdk` was deleted
// on that basis: the connectors left for nimbus-agent/nimbus-mcp-servers in #1347
// (2026-08-27), and a separate repository cannot import this one's source at all.

const TEST_SUPPORT = ["/testing/", "test-helpers\\.tsx?$", "-test-server\\.ts$"];

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    // ─────────────────── D2: no cycles ───────────────────
    {
      name: "no-circular",
      severity: "error",
      comment: "Circular imports forbidden inside any workspace.",
      from: {},
      to: { circular: true },
    },

    // ─────── D1: forbidden cross-package source imports ───────
    {
      name: "cli-no-import-gateway",
      severity: "error",
      comment: "CLI must talk to gateway via IPC, never source imports.",
      from: { path: "^packages/cli/src" },
      to: { path: "^packages/gateway/src" },
    },
    {
      name: "ui-no-import-gateway",
      severity: "error",
      comment: "UI must talk to gateway via IPC, never source imports.",
      from: { path: "^packages/ui/src" },
      to: { path: "^packages/gateway/src" },
    },
    {
      // The other half of CLAUDE.md's dependency rule ("`gateway` imports nothing from
      // cli/ui"). The two rules above only ever covered the client-to-gateway direction.
      name: "gateway-no-import-cli-ui",
      severity: "error",
      comment:
        "The gateway imports nothing from cli/ui: they are its IPC clients, not its dependencies.",
      from: { path: "^packages/gateway/src" },
      to: { path: "^packages/(cli|ui)/" },
    },

    {
      name: "registry-format-is-pure",
      severity: "error",
      comment:
        "packages/registry-format holds the shared registry rules and must stay runtime-neutral: it imports nothing from gateway/cli/ui.",
      from: { path: "^packages/registry-format/src" },
      // Any file in those packages, not only `src/` (e.g. `packages/gateway/compile-gateway.ts`).
      to: { path: "^packages/(gateway|cli|ui)/" },
    },

    // ─────────── D3: PAL leakage ───────────
    {
      name: "pal-isolation",
      severity: "error",
      comment:
        "Only platform/index.ts (and tests) may import win32/darwin/linux directly. " +
        "Business logic uses the PlatformServices interface.",
      from: {
        path: "^packages/gateway/src/",
        pathNot: ["^packages/gateway/src/platform/index\\.ts$", "\\.test\\.ts$", "/test/"],
      },
      to: {
        path: "^packages/gateway/src/platform/(win32|darwin|linux)\\.ts$",
      },
    },

    // ─────────── Test support stays out of the product ───────────
    {
      // The static rules, the invariant tests and the coverage floor do not scan test support, so
      // an import from production code would be a way around all three.
      name: "production-no-import-test-support",
      severity: "error",
      comment:
        "A `testing/` folder and a `*test-helpers.ts` or `*-test-server.ts` file are test support: only tests, and other test support, import them.",
      from: { path: "^packages/", pathNot: [...TEST_SUPPORT, "/test/"] },
      to: { path: TEST_SUPPORT },
    },
  ],

  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "tsconfig.base.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
    includeOnly: "^packages/",
    exclude: {
      // `^packages/ui/src-tauri/target/`: git-ignored Cargo output, anchored so a source dir named
      // `target` elsewhere is still audited. A local `tauri build` leaves generated (and
      // unparsable) `tauri-codegen-assets/*.js` under `packages/ui/src-tauri/target/`
      // (check-boundaries-build-output.test.ts).
      path: [
        "\\.test\\.ts$",
        "\\.test\\.tsx$",
        "/dist/",
        "^packages/ui/src-tauri/target/",
        "node_modules",
        "/__fixtures__/",
      ],
    },
  },
};
