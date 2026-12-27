/** What `nimbus init` prints for each outcome, and the next steps it suggests. */

import { gatewayLogLines } from "./gateway-log.ts";
import type { DemoSymbolLike, InitDeps, InitOutcome, RestartBlock } from "./types.ts";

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
  deps.error("  nimbus start       # start the Gateway on its own");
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

function reportRestartBlocked(deps: InitDeps, because: RestartBlock): void {
  deps.log("");
  switch (because.kind) {
    case "desktop-app":
      deps.log("The Nimbus desktop app runs this gateway, which loads folders when it starts.");
      deps.log("Choose Quit Nimbus in the app's tray menu, then open the app again.");
      deps.log(
        "If this message comes back, quit the app and run `nimbus stop` before nimbus init.",
      );
      break;
    case "cannot-start":
      deps.log("The running gateway loads folders when it starts, and init cannot restart it:");
      deps.log(`  ${because.reason}`);
      break;
    case "stop-failed":
      deps.log("The running gateway did not stop, so no new one was started.");
      break;
    case "still-not-loaded":
      deps.log("The gateway started but did not load this folder. The active profile probably has");
      deps.log(
        "its own [[filesystem.roots]], which replace the ones in nimbus.toml: add it there.",
      );
      break;
    case "not-answering":
      deps.log("The gateway is running but does not answer, so init left it as it is.");
      deps.log("Try nimbus init again in a moment. If this message comes back:");
      deps.log("  nimbus stop");
      deps.log("  nimbus start");
      break;
  }
  deps.error(
    because.kind === "still-not-loaded"
      ? "nimbus init: this repository was not indexed."
      : "nimbus init: this repository was not indexed. Once the Gateway has restarted, re-run nimbus init.",
  );
}

function reportRestartRequired(deps: InitDeps, because: RestartBlock | undefined): void {
  if (because !== undefined) {
    reportRestartBlocked(deps, because);
    return;
  }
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
      reportRestartRequired(deps, outcome.because);
      return;
    case "index-failed":
      reportIndexFailed(deps, outcome.message);
      return;
  }
}
