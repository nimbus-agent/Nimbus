import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";

import { BUNDLED_CONNECTORS } from "./bundled-connector-registry.ts";
import { UNBUNDLED_CONNECTOR_IDS } from "./connector-catalog.ts";
import { isRetiredConnector } from "./retired-connectors.ts";

const CONNECTOR_PACKAGE = "@nimbus-dev/connectors";

/**
 * The connector ids the installed package actually EXPOSES.
 *
 * Derived here rather than imported from the generator, so this test can disagree with a stale
 * generated file — that is the whole point of it.
 *
 * It used to scan `packages/mcp-connectors` for directories with `src/server.ts`. The connectors
 * now ship as a package, and the question that matters became stricter: what the exports map
 * exposes, not what exists on disk. A connector packed but absent from the exports map is
 * unreachable to this registry, and version 0.1.0 shipped exactly that shape for
 * `shared/connector-mode.ts` — present in the tarball, missing from `exports`, unimportable.
 */
function exportedIds(): string[] {
  const require = createRequire(import.meta.url);
  const manifest = require(`${CONNECTOR_PACKAGE}/package.json`) as {
    exports?: Record<string, unknown>;
  };
  return (
    Object.keys(manifest.exports ?? {})
      .filter((k) => k.startsWith("./"))
      .map((k) => k.slice(2))
      // Lowercase letters, digits and hyphens — the shape the launcher validates. `./package.json`
      // and `./shared/connector-mode.ts` are exports, not connectors.
      .filter((id) => /^[a-z0-9-]+$/.test(id))
      // Ids that ship as signed extensions are exported by the package but not bundled.
      .filter((id) => !(UNBUNDLED_CONNECTOR_IDS as readonly string[]).includes(id))
      // A retired connector is not bundled even while the pinned package still exports it.
      .filter((id) => !isRetiredConnector(id.replaceAll("-", "_")))
      .sort((a, b) => a.localeCompare(b))
  );
}

describe("BUNDLED_CONNECTORS", () => {
  test("contains exactly the connector packages that have an entrypoint", () => {
    const registered = Object.keys(BUNDLED_CONNECTORS).sort((a, b) => a.localeCompare(b));
    const exposed = exportedIds();
    const missing = exposed.filter((id) => !registered.includes(id));
    const extra = registered.filter((id) => !exposed.includes(id));
    // Name the fix in the failure itself: this test fires when someone adds a connector, and the
    // remedy is one command they have no reason to know about.
    expect({ missing, extra }, "registry is stale — run `bun run gen:connector-registry`").toEqual({
      missing: [],
      extra: [],
    });
  });

  test("covers every connector — a shrinking registry is the drift this guards", () => {
    expect(Object.keys(BUNDLED_CONNECTORS).length).toBeGreaterThanOrEqual(93);
  });

  test("readwise is not bundled: it ships as a signed extension", () => {
    expect(Object.keys(BUNDLED_CONNECTORS)).not.toContain("readwise");
  });

  test("google-photos is not bundled: the connector was retired", () => {
    expect(Object.keys(BUNDLED_CONNECTORS)).not.toContain("google-photos");
  });

  test("every entry is a lazy loader, not an eagerly evaluated module", () => {
    for (const [id, load] of Object.entries(BUNDLED_CONNECTORS)) {
      expect(typeof load, `${id} must be a function`).toBe("function");
    }
  });
});
