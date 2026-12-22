import { appendFileSync, mkdirSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import type { DestinationStream, Logger } from "pino";
import pino from "pino";

import { redactForLog } from "../honeytoken/log-redact.ts";
import { redactHoneytokens } from "../honeytoken/match.ts";
import { processEnvGet } from "./env-access.ts";
import {
  OWNER_ONLY_DIR_MODE,
  OWNER_ONLY_FILE_MODE,
  tightenToOwnerOnly,
} from "./owner-only-mode.ts";
import { createDarwinPaths, createLinuxPaths, createWindowsPaths } from "./paths.ts";

export function gatewayLogBasename(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `gateway-${String(y)}-${m}-${day}.log`;
}

export function gatewayDailyLogPath(logDir: string): string {
  return join(logDir, gatewayLogBasename());
}

/**
 * Today's daily-log path for the host OS, or `null` on an unsupported platform. The single
 * per-OS resolution used by both the emergency logger and the lifecycle diagnostics — the
 * platform branching lives here, in the one file already sanctioned for it.
 *
 * `os` defaults to the host and every production caller omits it. It is a parameter only so each
 * arm is assertable from any runner, not only from the one OS it names — the authoritative coverage
 * run is Linux-only — the same reason `sqlite-runtime.ts`'s `bundledSqlitePath` takes one.
 */
export function platformDailyLogPath(os: NodeJS.Platform = platform()): string | null {
  switch (os) {
    case "win32":
      return gatewayDailyLogPath(createWindowsPaths().logDir);
    case "darwin":
      return gatewayDailyLogPath(createDarwinPaths().logDir);
    case "linux":
      return gatewayDailyLogPath(createLinuxPaths().logDir);
    default:
      return null;
  }
}

const PINO_REDACT_PATHS: readonly string[] = [
  "*.token",
  "*.secret",
  "oauth.*",
  "*.password",
  "*.key",
  "apiKey",
  "api_key",
  "token",
  "secret",
  "password",
  "accessToken",
  "refreshToken",
  "bot_token",
  "app_password",
  "api_token",
  "authorization",
  "Authorization",
  "*.apiKey",
  "*.api_key",
  "*.accessToken",
  "*.refreshToken",
  "*.bot_token",
  "*.app_password",
  "*.api_token",
  "*.headers.authorization",
  "*.headers.Authorization",
  "*.config.headers.authorization",
  "*.config.headers.Authorization",
  "err.headers.authorization",
  "err.headers.Authorization",
  "err.config.headers.authorization",
  "err.config.headers.Authorization",
  "err.apiKey",
  // audit-ignore-next-line D11-vault-key (log-redaction key path, not vault-key construction)
  "err.api_key",
  // audit-ignore-next-line D11-vault-key (log-redaction key path, not vault-key construction)
  "err.token",
  "err.accessToken",
];

export const REDACT_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  /Bearer\s+[A-Za-z0-9._\-+/=]+/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /sk-ant-[A-Za-z0-9_-]{16,}/g,
  /ghp_[A-Za-z0-9]{16,}/g,
  /gho_[A-Za-z0-9]{16,}/g,
  /xox[baprs]-[A-Za-z0-9-]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
];

/**
 * A credential that matches no token family above but is labelled as one, e.g. an error message
 * quoting `api_key=plainsecret` or a URL's `?access_token=…`. The label goes too.
 */
const CREDENTIAL_LABELS: ReadonlySet<string> = new Set([
  "apikey",
  "api_key",
  "api-key",
  "accesstoken",
  "access_token",
  "access-token",
  "refreshtoken",
  "refresh_token",
  "refresh-token",
  "clientsecret",
  "client_secret",
  "client-secret",
  "secret",
  "password",
  "passwd",
]);

/** A label-shaped word (at most one `_`/`-` join) and its `=`/`:` separator. */
const LABEL_THEN_SEPARATOR = /\b([a-z]+(?:[_-][a-z]+)?)\s*[=:]\s*/gi;

/** A character that ends an unquoted labelled value. */
const UNQUOTED_VALUE_END = /[\s"'&,;]/;

/**
 * Where a labelled value starting at `from` ends, or `undefined` when there is none. A quoted value
 * is consumed whole (spaces included) up to its closing quote. An UNCLOSED quote runs to the end of
 * its line: the former regex left `password="hunter2` in plaintext, and over-redacting the rest of
 * one line is the safe direction (a following stack trace line stays readable). An unquoted value
 * runs to the first `UNQUOTED_VALUE_END`.
 */
function labelledValueEnd(s: string, from: number): number | undefined {
  const quote = s[from];
  if (quote === '"' || quote === "'") {
    const close = s.indexOf(quote, from + 1);
    if (close !== -1) return close + 1;
    const eol = s.slice(from).search(/[\r\n]/);
    return eol === -1 ? s.length : from + eol;
  }
  let end = from;
  while (end < s.length && !UNQUOTED_VALUE_END.test(s[end] as string)) end++;
  return end === from ? undefined : end;
}

/** Replaces each labelled credential (label, separator and value) with `[REDACTED]`. */
function scrubLabelledCredentials(s: string): string {
  const re = new RegExp(LABEL_THEN_SEPARATOR);
  let out = "";
  let copied = 0;
  for (let m = re.exec(s); m !== null; m = re.exec(s)) {
    const isLabel = CREDENTIAL_LABELS.has((m[1] ?? "").toLowerCase());
    const end = isLabel ? labelledValueEnd(s, m.index + m[0].length) : undefined;
    if (end === undefined) {
      // Not a credential here: a label can still start one character on, as the regex would.
      re.lastIndex = m.index + 1;
      continue;
    }
    out += `${s.slice(copied, m.index)}[REDACTED]`;
    copied = end;
    re.lastIndex = end;
  }
  return out + s.slice(copied);
}

export function scrubRedactedValuePatterns(s: string): string {
  let out = s;
  for (const re of REDACT_VALUE_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return scrubLabelledCredentials(out);
}

function pinoLogFormatter(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...o };
  const e = out["err"];
  if (e !== null && typeof e === "object") {
    // An `Error`'s `message` and `stack` are NON-ENUMERABLE, so `{ ...err }` yields `{}` — the
    // scrubbing below then has nothing to scrub and pino writes `"err":{}`. Every one of the
    // gateway's bare `logger.warn({ err }, ...)` sites was logging an empty object because of
    // this line. Observed in production: "embedding worker failed to initialize; semantic search
    // disabled" logged with `"err":{}` across 397 heartbeats — the capability was off and the
    // reason was unknowable from the log.
    //
    // A pino `serializers.err` does NOT fix it: `formatters.log` runs BEFORE serializers, so the
    // spread here destroys the Error before a serializer would ever see it (verified directly —
    // adding one leaves the output as `{}`). The named properties have to be read out here.
    //
    // The class goes in `name`, not `type`: pino's own err serializer runs AFTER this formatter
    // and overwrites `type` with the constructor name of whatever plain object it receives, which
    // is always "Object" once we have converted the Error. `name` survives untouched.
    const eObj =
      e instanceof Error
        ? { name: e.name, message: e.message, stack: e.stack }
        : { ...(e as Record<string, unknown>) };
    const msg = eObj["message"];
    if (typeof msg === "string") {
      eObj["message"] = scrubRedactedValuePatterns(msg);
    }
    const stack = eObj["stack"];
    if (typeof stack === "string") {
      eObj["stack"] = scrubRedactedValuePatterns(stack);
    }
    out["err"] = eObj;
  }
  return out;
}

function pinoLogMethodHook(
  this: unknown,
  args: unknown[],
  method: (...a: unknown[]) => void,
): void {
  // I69 before the patterns: they would replace a decoy unseen.
  const scrubbed = args
    .map(redactForLog)
    .map((a) => (typeof a === "string" ? scrubRedactedValuePatterns(a) : a));
  method.apply(this, scrubbed);
}

const ALLOWED_LEVELS = new Set<string>([
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
]);

function resolveLogLevel(): string {
  const raw = processEnvGet("NIMBUS_LOG_LEVEL");
  if (raw !== undefined && raw !== "" && ALLOWED_LEVELS.has(raw)) {
    return raw;
  }
  return "warn";
}

/** The scrubbing every gateway logger has: redacted paths, credential patterns, planted decoys (I69). */
const SCRUBBING = {
  redact: [...PINO_REDACT_PATHS],
  formatters: { log: pinoLogFormatter },
  hooks: { logMethod: pinoLogMethodHook },
};

/** The one way to build a gateway logger outside this file: `pino(...)` alone scrubs nothing. */
export function scrubbedPino(
  opts: { name?: string; level?: string },
  dest?: DestinationStream,
): Logger {
  return dest === undefined
    ? pino({ ...opts, ...SCRUBBING })
    : pino({ ...opts, ...SCRUBBING }, dest);
}

export function createGatewayPinoLogger(logDir: string): Logger {
  const level = resolveLogLevel();
  const logPath = gatewayDailyLogPath(logDir);
  const baseOpts = { level, ...SCRUBBING };

  // Ensure the target directory exists before the async destination opens it. The daily log is
  // best-effort, so directory creation must never throw out of logger construction — mkdirSync can
  // fail (EACCES/ENOSPC/EROFS); swallow it and let the destination's async `error` handler below
  // absorb the subsequent open failure (mirrors emergencyGatewayLog's defensive try/catch).
  try {
    mkdirSync(logDir, { recursive: true, mode: OWNER_ONLY_DIR_MODE });
  } catch {
    /* best-effort daily log — ignore directory-creation failures */
  }

  // Owner-only on creation; a file left by an older install is tightened. Log lines can carry
  // item titles, queries and URLs, so they get the same protection as the index.
  tightenToOwnerOnly(logPath);
  const fileDest = pino.destination({ dest: logPath, sync: false, mode: OWNER_ONLY_FILE_MODE });
  // `sync: false` opens and flushes on a later tick via a background SonicBoom stream. Without an
  // `error` listener an async open/flush failure (e.g. the dir was removed after the logger was
  // built, as happens for short-lived loggers in tests) becomes an unhandled `error` event that
  // can crash the process or be mis-attributed to an unrelated in-flight test. The daily log is
  // best-effort: swallow these async errors rather than let them escape.
  fileDest.on("error", () => {
    /* best-effort daily log — ignore async open/flush failures */
  });

  if (process.stdout.isTTY === true) {
    return pino(
      baseOpts,
      pino.multistream([
        { level, stream: process.stdout },
        { level, stream: fileDest },
      ]),
    );
  }
  return pino(baseOpts, fileDest);
}

export function createGatewayPinoLoggerForStream(
  stream: NodeJS.WritableStream,
  level = "warn",
): Logger {
  return pino({ level, ...SCRUBBING }, stream);
}

/** Append a fatal line to the HOST's daily log. Best-effort: never throws. */
export function emergencyGatewayLog(err: unknown): void {
  emergencyGatewayLogForPlatform(err, platform());
}

/**
 * {@link emergencyGatewayLog} for an explicit platform, so each arm is assertable from any runner
 * (see {@link platformDailyLogPath}). A separate export rather than a defaulted second parameter on
 * purpose: an error logger is exactly what gets handed to `process.on("uncaughtException", …)`,
 * whose listener receives `(err, origin)` — a defaulted `os` would silently take the origin string
 * as the platform, resolve no log path, and record nothing.
 */
export function emergencyGatewayLogForPlatform(err: unknown, os: NodeJS.Platform): void {
  try {
    const path = platformDailyLogPath(os);
    if (path === null) {
      return;
    }
    mkdirSync(dirname(path), { recursive: true, mode: OWNER_ONLY_DIR_MODE });
    // This can run before boot's directory pass (a failure inside platform setup), so an older
    // install's 0755/0644 must be tightened here too, not only on creation.
    tightenToOwnerOnly(dirname(path));
    tightenToOwnerOnly(path);
    // Scrubbed like every pino line (`pinoLogFormatter`): a fatal stack can quote a token.
    const msg = scrubRedactedValuePatterns(
      redactHoneytokens(err instanceof Error ? (err.stack ?? err.message) : String(err)),
    );
    appendFileSync(path, `[${new Date().toISOString()}] [gateway] fatal: ${msg}\n`, {
      encoding: "utf8",
      mode: OWNER_ONLY_FILE_MODE,
    });
  } catch {
    /* ignore secondary failures */
  }
}
