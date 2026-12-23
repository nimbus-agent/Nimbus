// D55 (Phase 12 Wave 4, invariant I69): every place a planted decoy could leave through looks for one.
//   `honeytoken-site-missing`: each site below, comments and strings stripped, calls its check as often as it must. Taking a call
//       out, or moving the code without it, fails here before any test runs.
//   `honeytoken-bare-logger`: in the gateway `pino(` is called only in `platform/gateway-log-file.ts`, whose loggers
//       all redact; elsewhere a logger comes from `scrubbedPino`.
// Stated bound: a text scan. That a check runs BEFORE the thing it guards is what the I69 tests prove.

import { stripComments, stripStringLiterals } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

const G = "packages/gateway/src/";

export interface HoneytokenSite {
  readonly file: string;
  readonly call: string;
  readonly times: number;
}

export const HONEYTOKEN_SITES: readonly HoneytokenSite[] = [
  // The gate, the before-state dry run and the drift check.
  { file: "engine/executor.ts", call: "caughtHoneytoken(", times: 3 },
  // The definition, the request and the script read from a file.
  { file: "exec/exec-gate.ts", call: "refuseHoneytoken(", times: 3 },
  { file: "computer-use/cu-gate.ts", call: "assertNoHoneytoken(req)", times: 1 },
  { file: "computer-use/cu-gate.ts", call: "honeytokenRefusal(", times: 2 },
  { file: "toolgen/toolgen-broker.ts", call: "this.#refuseHoneytoken(", times: 2 },
  { file: "ipc/server/server.ts", call: "caughtHoneytoken(", times: 1 },
  { file: "ipc/server/server.ts", call: "redactHoneytokensIn(", times: 1 },
  { file: "ipc/http-server.ts", call: "withoutHoneytokenRequests(req", times: 1 },
  { file: "honeytoken/http-check.ts", call: "await checkHttpRequest(req)", times: 1 },
  { file: "honeytoken/http-check.ts", call: "redactHttpResponse(await", times: 1 },
  { file: "egress/model-egress.ts", call: "refuseHoneytokenEgress(", times: 1 },
  { file: "egress/mastra-model-egress.ts", call: "refuseHoneytokenEgress(", times: 1 },
  { file: "egress/embedding-egress.ts", call: "refuseHoneytokenEgress(", times: 1 },
  { file: "extensions/spawn-env.ts", call: "caughtHoneytoken(", times: 1 },
  { file: "platform/gateway-log-file.ts", call: ".map(redactForLog)", times: 1 },
  { file: "platform/gateway-log-file.ts", call: "redactForLog(err instanceof", times: 1 },
  { file: "egress/chatops-egress.ts", call: "caughtHoneytoken(", times: 2 },
  { file: "share/share-gate.ts", call: "caughtHoneytoken(", times: 1 },
  { file: "share/share-forward.ts", call: "caughtHoneytoken(", times: 1 },
  { file: "ipc/lan-server.ts", call: "caughtHoneytoken(", times: 1 },
  { file: "ipc/lan-server.ts", call: "redactHoneytokensIn(", times: 1 },
  { file: "index/item-store.ts", call: "withoutHoneytokens(", times: 1 },
  { file: "ipc/guard-commit-rpc.ts", call: "honeytokenLines(", times: 1 },
];

/** Text in a comment or a string is no call. */
const codeOf = (source: string): string => stripStringLiterals(stripComments(source));

const LOGGER_FACTORY = `${G}platform/gateway-log-file.ts`;
const BARE_LOGGER = /(?<![.\w])pino\s*\(/g;

function isGatewaySource(path: string): boolean {
  return (
    path.startsWith(G) &&
    path !== LOGGER_FACTORY &&
    !path.startsWith(`${G}testing/`) &&
    !/\.(?:test|test-helpers)\.ts$|-test-helpers\.ts$/.test(path)
  );
}

function missingSites(files: readonly FileEntry[]): Violation[] {
  const source = new Map(files.map((f) => [f.relPath, f.contents]));
  return HONEYTOKEN_SITES.flatMap((site) => {
    const code = codeOf(source.get(G + site.file) ?? "");
    const found = code.split(site.call).length - 1;
    return found >= site.times
      ? []
      : [
          {
            rule: "honeytoken-site-missing",
            file: G + site.file,
            line: 1,
            snippet: `${site.call} found ${String(found)} times, must be ${String(site.times)}`,
          },
        ];
  });
}

function bareLoggers(files: readonly FileEntry[]): Violation[] {
  return files
    .filter((f) => isGatewaySource(f.relPath))
    .flatMap((f) => {
      const code = codeOf(f.contents);
      return [...code.matchAll(BARE_LOGGER)].map((m) => {
        const line = code.slice(0, m.index).split("\n").length;
        return {
          rule: "honeytoken-bare-logger",
          file: f.relPath,
          line,
          snippet: (f.contents.split("\n")[line - 1] ?? "").trim(),
        };
      });
    });
}

export function checkHoneytokenSites(files: readonly FileEntry[]): Violation[] {
  return [...missingSites(files), ...bareLoggers(files)];
}
