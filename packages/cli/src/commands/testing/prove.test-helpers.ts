// The mocks have to be in place before the command module below is loaded.
import "../../../test/helpers/cli-mocks.ts";

// Imported AFTER cli-mocks installs the gateway-process / ipc-client module mocks (mirrors
// audit.test.ts) so the withIpc/withConsentIpc paths resolve the fake gateway state + IPC client.
const proveMod = await import("../prove.ts");
export const {
  COVERAGE_CLASS_LABELS,
  formatProveResult,
  resolvePruneBeforeTs,
  runEgress,
  runEgressReport,
  runEgressVerify,
  runProve,
} = proveMod;

// Mirrors the gateway's THIS_BINARY_COVERAGE (`gateway/src/egress/egress-coverage.ts`): SIX
// classes, of which `task` and `mcp` are observed per-call and the rest are `none`. A
// correctly-booted gateway with an intact chain looks like this.
//
// This is a HAND-MAINTAINED MIRROR and nothing typechecks it: `ProveCompleteness.coverage` is
// `Record<string, string>` because the dependency rule forbids the CLI importing gateway source,
// so a fixture that has gone stale stays green while asserting output no real gateway can produce.
// It did exactly that once — this fixture modelled five classes for a release after `mcp` landed,
// which is how the missing `mcp` entry in COVERAGE_CLASS_LABELS reached production. If you change
// COVERAGE_CLASSES gateway-side, change this too, and check the asserted scope strings below.
export const COVERED_COMPLETENESS = {
  coverage: {
    mcp: "per-call",
    task: "per-call",
    session: "none",
    sync: "none",
    model: "none",
    peer: "none",
  },
  indeterminate: false,
};

/** The all-none vector a gateway reports when no boot marker covers the window. */
export const UNCOVERED_COVERAGE = {
  mcp: "none",
  task: "none",
  session: "none",
  sync: "none",
  model: "none",
  peer: "none",
};
