import { intro, outro } from "@clack/prompts";
import { runAccessCli } from "./commands/access.ts";
import {
  printHelp,
  runAdmin,
  runAgentCmd,
  runApprovalsCmd,
  runApproveCmd,
  runAsk,
  runAudit,
  runBench,
  runBriefingCommand,
  runCapturesCmd,
  runCatalog,
  runCatchupCli,
  runChangelogCommand,
  runChatops,
  runClip,
  runComputer,
  runConfig,
  runConflictsCli,
  runConnector,
  runCostCommand,
  runData,
  runDb,
  runDecisionsCommand,
  runDemo,
  runDeployCli,
  runDeps,
  runDesktop,
  runDiag,
  runDoctor,
  runEgress,
  runEval,
  runExcellenceCommand,
  runExec,
  runExpertCli,
  runExplainCmd,
  runExtension,
  runFlagsCommand,
  runFleet,
  runGhostCli,
  runGlossaryCommand,
  runGuard,
  runHoneytoken,
  runHuddleCli,
  runIacCmd,
  runIdentity,
  runImpactCli,
  runIncidentCommand,
  runIndexCmd,
  runInit,
  runJanitorCli,
  runLan,
  runLlm,
  runMcpServer,
  runMediaCmd,
  runMemoryCommand,
  runMetricsCli,
  runNegotiateCommand,
  runNotificationsCmd,
  runOncallCommand,
  runOwnersCommand,
  runPack,
  runPanic,
  runPeople,
  runPolicy,
  runPreflightCli,
  runPreMortemCommand,
  runPreReviewCommand,
  runProfile,
  runProve,
  runQuery,
  runRegistry,
  runRepl,
  runScaffold,
  runScheduleCmd,
  runScim,
  runSearch,
  runSecurity,
  runServe,
  runServicesCommand,
  runSession,
  runShare,
  runStandupCommand,
  runStart,
  runStats,
  runStatus,
  runStatuspageCommand,
  runStop,
  runTailCommand,
  runTeamEntry,
  runTelemetry,
  runTest,
  runTool,
  runTribal,
  runTrust,
  runTui,
  runUpdate,
  runVault,
  runVerifyShare,
  runWatch,
  runWhyCli,
  runWorkflowCli,
  runWorkflowFromFile,
  runWow,
} from "./commands/index.ts";
import { printIndexHelp } from "./commands/index-cmd.ts";
import { runPostureCli } from "./commands/posture.ts";
import { runSupplyChainCli } from "./commands/supply-chain.ts";
import { classifyTopLevelError } from "./lib/cli-exit.ts";
import { createCliFileLogger } from "./lib/cli-logger.ts";
import { commandUsageText, shouldInterceptHelp } from "./lib/command-help.ts";
import { demoBannerLine, readDemoSeedMarker } from "./lib/demo-banner.ts";
import { applyDemoFlag } from "./lib/demo-flag.ts";
import { loggedCommand, withoutValues } from "./lib/logged-command.ts";
import { unknownCommandText } from "./lib/unknown-command.ts";
import { type CliBasePaths, cliOwnPaths, getCliBasePaths } from "./paths.ts";
import { NIMBUS_VERSION } from "./version.ts";

const rawArgv = applyDemoFlag(process.argv.slice(2), process.env);
const isInteractiveShell = process.stdin.isTTY === true && process.stdout.isTTY === true;

const isPiped = process.stdout.isTTY !== true;
const isJsonMode = rawArgv.includes("--json");
const isExplicitlyQuiet = process.env["NIMBUS_QUIET"] === "1";

const shouldSuppressBanner = isPiped || isJsonMode || isExplicitlyQuiet;

type CommandHandler = (args: string[]) => Promise<void> | void;

const COMMAND_HANDLERS: Readonly<Record<string, CommandHandler>> = {
  start: runStart,
  stop: runStop,
  status: runStatus,
  db: runDb,
  diag: runDiag,
  tail: runTailCommand,
  query: runQuery,
  telemetry: runTelemetry,
  tui: runTui,
  update: runUpdate,
  doctor: runDoctor,
  config: runConfig,
  profile: runProfile,
  serve: runServe,
  test: runTest,
  ask: runAsk,
  explain: runExplainCmd,
  agent: runAgentCmd,
  approvals: runApprovalsCmd,
  approve: runApproveCmd,
  captures: runCapturesCmd,
  catalog: runCatalog,
  catchup: runCatchupCli,
  changelog: runChangelogCommand,
  excellence: runExcellenceCommand,
  conflicts: runConflictsCli,
  decisions: runDecisionsCommand,
  demo: runDemo,
  expert: runExpertCli,
  ghost: runGhostCli,
  glossary: runGlossaryCommand,
  huddle: runHuddleCli,
  impact: runImpactCli,
  janitor: runJanitorCli,
  index: runIndexCmd,
  init: runInit,
  vault: runVault,
  audit: runAudit,
  connector: runConnector,
  cost: runCostCommand,
  data: runData,
  deps: runDeps,
  deploy: runDeployCli,
  desktop: runDesktop,
  extension: runExtension,
  pack: runPack,
  registry: runRegistry,
  trust: runTrust,
  people: runPeople,
  preflight: runPreflightCli,
  search: runSearch,
  posture: runPostureCli,
  access: runAccessCli,
  security: runSecurity,
  "supply-chain": runSupplyChainCli,
  session: runSession,
  workflow: runWorkflowCli,
  watch: runWatch,
  why: runWhyCli,
  repl: runRepl,
  run: runWorkflowFromFile,
  scaffold: runScaffold,
  schedule: runScheduleCmd,
  iac: runIacCmd,
  lan: runLan,
  llm: runLlm,
  media: runMediaCmd,
  metrics: runMetricsCli,
  standup: runStandupCommand,
  oncall: runOncallCommand,
  statuspage: runStatuspageCommand,
  flags: runFlagsCommand,
  services: runServicesCommand,
  briefing: runBriefingCommand,
  memory: runMemoryCommand,
  incident: runIncidentCommand,
  stats: runStats,
  negotiate: runNegotiateCommand,
  notifications: runNotificationsCmd,
  owners: runOwnersCommand,
  "pre-mortem": runPreMortemCommand,
  "pre-review": runPreReviewCommand,
  team: runTeamEntry,
  identity: runIdentity,
  scim: runScim,
  policy: runPolicy,
  guard: runGuard,
  honeytoken: runHoneytoken,
  panic: runPanic,
  chatops: runChatops,
  tribal: runTribal,
  admin: runAdmin,
  share: runShare,
  "verify-share": runVerifyShare,
  "mcp-server": runMcpServer,
  prove: runProve,
  egress: runEgress,
  exec: runExec,
  clip: runClip,
  computer: runComputer,
  tool: runTool,
  wow: runWow,
};

const HELP_ALIASES = new Set(["help", "--help", "-h"]);
const VERSION_ALIASES = new Set(["--version", "-v", "version"]);

/** Commands dispatched by name below, outside COMMAND_HANDLERS (each returns its own exit code). */
const UNLISTED: ReadonlySet<string> = new Set(["bench", "fleet", "eval"]);

function isKnownCommand(command: string): boolean {
  return Object.hasOwn(COMMAND_HANDLERS, command) || UNLISTED.has(command);
}

async function dispatchCommand(command: string, args: string[]): Promise<void> {
  if (VERSION_ALIASES.has(command)) {
    console.log(NIMBUS_VERSION);
    return;
  }
  if (HELP_ALIASES.has(command)) {
    printHelp();
    return;
  }
  // `--help` / `-h` anywhere after a known command prints its usage and ends here: no gateway
  // connection, no action, exit 0 (P2-01, P2-06). Handled before ANY handler runs so no command
  // can dial the gateway or write first.
  if (isKnownCommand(command) && shouldInterceptHelp(command, args)) {
    if (command === "index") printIndexHelp();
    else console.log(commandUsageText(command));
    return;
  }
  if (command === "bench") {
    process.exitCode = await runBench(args);
    return;
  }
  // Not in COMMAND_HANDLERS: `runFleet` returns `Promise<number>` (mirroring `runBench`), and the
  // generic path below discards a handler's return value — that would silently keep
  // `process.exitCode` at 0 no matter what a fleet run actually did.
  if (command === "fleet") {
    process.exitCode = await runFleet(args);
    return;
  }
  // Not in COMMAND_HANDLERS for the same reason as `fleet`: `runEval` returns an exit code.
  if (command === "eval") {
    process.exitCode = await runEval(args);
    return;
  }
  const handler = COMMAND_HANDLERS[command];
  if (handler === undefined) {
    console.error(unknownCommandText(command, [...Object.keys(COMMAND_HANDLERS), ...UNLISTED]));
    process.exitCode = 1;
    return;
  }
  await handler(args);
}

async function main(): Promise<void> {
  let paths: CliBasePaths;
  try {
    paths = getCliBasePaths();
  } catch (e) {
    // A path-resolution refusal (an ambiguous NIMBUS_DEMO value, or NIMBUS_DEMO combined with a
    // real-root override) must reach the user as a message rather than an unhandled rejection —
    // and nothing is logged, because the log directory is exactly what failed to resolve.
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
    return;
  }
  const own = cliOwnPaths(paths);
  // Spec § 5: every `--demo` command says, on stderr, that it is looking at synthetic data.
  // `nimbus demo` itself prints its own framing instead.
  if (paths.demo === true && rawArgv[0] !== "demo") {
    process.stderr.write(`${demoBannerLine(readDemoSeedMarker(own.dataDir), Date.now())}\n`);
  }
  if (!shouldSuppressBanner) intro("Nimbus");
  const { logger } = await createCliFileLogger(own);
  logger.info({ event: "cli.invoke", ...loggedCommand(rawArgv, isKnownCommand) }, "invoke");

  try {
    if (rawArgv.length === 0 && isInteractiveShell) {
      await runRepl([]);
    } else {
      const [command = "help", ...args] = rawArgv;
      await dispatchCommand(command, args);
    }
  } catch (e) {
    const cls = classifyTopLevelError(e);
    if (cls.kind === "cli-exit") {
      // The throwing site already wrote its message. Print nothing, and skip the "Done." outro —
      // `process.exit` never reached it, so showing it after a failure would be a regression.
      process.exitCode = cls.code;
      logger.info({ event: "cli.exit", exitCode: cls.code }, "command exited");
      return;
    }
    const forLog = (text: string): string => withoutValues(text, rawArgv);
    logger.error(
      {
        event: "cli.error",
        err:
          e instanceof Error
            ? { type: e.name, message: forLog(e.message), stack: forLog(e.stack ?? "") }
            : { message: forLog(String(e)) },
      },
      forLog(cls.message),
    );
    console.error(cls.message);
    process.exitCode = 1;
  } finally {
    logger.info({ event: "cli.finished", exitCode: process.exitCode ?? 0 }, "finished");
  }

  if (!shouldSuppressBanner) outro("Done.");
}

await main();
