/** What `nimbus init` prints for each outcome, and the next steps it suggests. */

import { gatewayLogLines } from "./gateway-log.ts";
import type { DemoSymbolLike, InitDeps, InitOutcome } from "./types.ts";

/**
 * The closing suggestion.
 *
 * A concrete `file:line` is printed ONLY when the index actually produced one.
 * Anything else falls back to the placeholder form — promising a location the
 * command cannot produce is the specific failure this shape exists to prevent.
 */
export function nextStepLines(demo: DemoSymbolLike | null, gatewayRunning: boolean): string[] {
  if (demo !== null) {
    const lines = [
      "",
      "Try it:",
      `  nimbus why ${demo.file}:${String(demo.line)}   # ${demo.name}`,
    ];
    // Only when something was actually indexed — `nimbus wow` needs a real substrate to tour.
    if (gatewayRunning) lines.push("  nimbus wow");
    return lines;
  }
  // `nimbus start` FIRST when nothing started the gateway, because both commands below need one
  // and neither says so. `--no-sync` returns `config-only` without ever starting it, so this list
  // used to end a successful `nimbus init --no-sync` by naming two commands that both exit 1 with
  // "Gateway is not running" — verified on a clean Windows sandbox against v2.18.1.
  //
  // `gatewayRunning` is a REQUIRED parameter rather than an optional flag defaulting to true: the
  // two callers sit in genuinely different states — one has just indexed through a live gateway,
  // the other deliberately started nothing — and a default would silently give the wrong list to
  // whichever caller forgot. Required makes a third caller a compile error instead.
  const steps = gatewayRunning ? [] : ["  nimbus start"];
  const lines = [
    "",
    "Next:",
    ...steps,
    "  nimbus connector detect",
    "  nimbus connector sync filesystem",
    "  nimbus why <file>:<line>",
  ];
  if (gatewayRunning) lines.push("  nimbus wow");
  return lines;
}

function reportGatewayUnavailable(deps: InitDeps, outsideRepo: boolean): void {
  deps.error("");
  deps.error("nimbus init: the Gateway never became ready, so nothing was indexed.");
  if (!outsideRepo) {
    deps.error("  The nimbus.toml edit above is done — re-running init will not repeat it.");
  }
  deps.error("");
  for (const line of gatewayLogLines(deps.gatewayLogTail())) {
    deps.error(line);
  }
  deps.error("");
  deps.error("What to try:");
  deps.error("  nimbus doctor      # check the OS prerequisites the Gateway needs");
  deps.error("  nimbus start       # start it again and read the error in full");
  deps.error("Then re-run: nimbus init");
}

function reportIndexFailed(deps: InitDeps, message: string): void {
  deps.error("");
  deps.error("nimbus init: indexing did not complete — the Gateway is up, but the sync failed.");
  deps.error(`  ${message}`);
  deps.error("");
  for (const line of gatewayLogLines(deps.gatewayLogTail())) {
    deps.error(line);
  }
  deps.error("");
  deps.error("What to try:");
  deps.error("  nimbus connector sync filesystem   # re-run just the sync");
  deps.error("  nimbus doctor");
}

function reportRestartRequired(deps: InitDeps): void {
  deps.log("");
  deps.log("A gateway is already running and loads filesystem roots at startup.");
  deps.log("Restart it to pick up the new root:");
  deps.log("  nimbus stop");
  deps.log("  nimbus start");
  deps.error(
    "nimbus init: this repository was not indexed — restart the running Gateway, then re-run nimbus init.",
  );
}

function reportIndexed(deps: InitDeps, demo: DemoSymbolLike | null): void {
  if (demo === null) {
    deps.log("");
    deps.log("Indexed this repository — no symbol to suggest yet.");
  }
  // The gateway is necessarily up here — this path only runs after indexing through it.
  for (const line of nextStepLines(demo, true)) {
    deps.log(line);
  }
}

/** The single place an outcome becomes output. */
export function reportOutcome(outcome: InitOutcome, deps: InitDeps): void {
  switch (outcome.kind) {
    case "no-repo":
      deps.log("No git repository here, so nothing was indexed from this folder.");
      if (!outcome.gatewayUp) {
        deps.log("");
        deps.log("Next:");
        deps.log("  nimbus start");
        deps.log("  nimbus init");
      }
      return;
    case "config-only":
      // `--no-sync` wrote the config and deliberately started nothing, so the reader needs
      // `nimbus start` before either of the commands below will work.
      for (const line of nextStepLines(null, false)) {
        deps.log(line);
      }
      return;
    case "indexed":
      reportIndexed(deps, outcome.demo);
      return;
    case "gateway-unavailable":
      reportGatewayUnavailable(deps, outcome.outsideRepo === true);
      return;
    case "restart-required":
      reportRestartRequired(deps);
      return;
    case "index-failed":
      reportIndexFailed(deps, outcome.message);
      return;
  }
}
