import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import { type SpawnCaptureOptions, spawnCapture } from "../../platform/spawn-capture.ts";
import { syncPassCursorSuccess } from "../../sync/pass-cursor-sync-result.ts";
import { awsCliFailed, notJson } from "../../sync/request-failed.ts";
import { type SyncContext, type SyncResult, syncNoopResult } from "../../sync/types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { readConnectorSecret } from "../connector-vault.ts";
import { cliEnvFor } from "../local-auth/local-auth-env.ts";
import { asRecord, extractArray, stringField } from "../unknown-record.ts";

interface AwsCredentialFields {
  readonly ak: string;
  readonly sk: string;
  readonly reg: string;
  readonly prof: string;
}

async function readAwsCredentialFields(vault: NimbusVault): Promise<AwsCredentialFields> {
  const ak = (await readConnectorSecret(vault, "aws", "access_key_id"))?.trim() ?? "";
  const sk = (await readConnectorSecret(vault, "aws", "secret_access_key"))?.trim() ?? "";
  const reg = (await readConnectorSecret(vault, "aws", "default_region"))?.trim() ?? "";
  const prof = (await readConnectorSecret(vault, "aws", "profile"))?.trim() ?? "";
  return { ak, sk, reg, prof };
}

/**
 * Usable combinations for the shared `aws.*` credential fields:
 *  - access key + secret + (region OR profile), or
 *  - profile alone (no access key).
 */
function hasUsableAwsCredentialFields(f: AwsCredentialFields): boolean {
  return (
    (f.ak !== "" && f.sk !== "" && (f.reg !== "" || f.prof !== "")) ||
    (f.prof !== "" && f.ak === "")
  );
}

/**
 * Whether the shared `aws.*` vault keys carry a usable credential combination — the SAME
 * predicate `awsCredentialsExtra` gates its spawn on, exposed standalone (vault-only, no
 * `SyncContext`) so `sync/connector-configured.ts` can reuse it as the configured-check for
 * every AWS-CLI-derived syncable (`athena`/`cloudwatch`/`sagemaker`) without duplicating the
 * usable-combination formula and risking drift between the two call sites.
 */
/**
 * The same fields, read through a connector's SHARED-credential capability instead of a vault
 * handle. Both forms exist deliberately: `hasUsableAwsCredentials` below is called by
 * `sync/connector-configured.ts` for I29's derived check, which runs gateway-side and legitimately
 * holds the vault, while a syncable has only its capability.
 */
async function readAwsCredentialFieldsVia(
  getShared: SyncContext["getSharedSecret"],
): Promise<AwsCredentialFields> {
  const ak = (await getShared("aws", "access_key_id"))?.trim() ?? "";
  const sk = (await getShared("aws", "secret_access_key"))?.trim() ?? "";
  const reg = (await getShared("aws", "default_region"))?.trim() ?? "";
  const prof = (await getShared("aws", "profile"))?.trim() ?? "";
  return { ak, sk, reg, prof };
}

export async function hasUsableAwsCredentials(vault: NimbusVault): Promise<boolean> {
  return hasUsableAwsCredentialFields(await readAwsCredentialFields(vault));
}

/**
 * Resolve the AWS credential environment from the shared `aws.*` vault keys
 * (`access_key_id`, `secret_access_key`, `default_region`, `profile`). Returns
 * the scoped env map to inject at spawn time, or `null` when no usable
 * credential combination is present (the caller degrades to a no-op).
 *
 * Usable combinations:
 *  - access key + secret + (region OR profile), or
 *  - profile alone (no access key).
 *
 * Shared by every AWS-CLI-backed connector (aws, athena, …). Adding a connector
 * that reuses AWS creds means importing this helper rather than re-reading keys.
 */
export async function awsCredentialsExtra(
  ctx: SyncContext,
): Promise<Record<string, string> | null> {
  const fields = await readAwsCredentialFieldsVia(ctx.getSharedSecret);
  if (!hasUsableAwsCredentialFields(fields)) {
    return null;
  }
  const { ak, sk, reg, prof } = fields;
  const extra: Record<string, string> = {};
  if (ak !== "") {
    extra["AWS_ACCESS_KEY_ID"] = ak;
  }
  if (sk !== "") {
    extra["AWS_SECRET_ACCESS_KEY"] = sk;
  }
  if (reg !== "") {
    extra["AWS_DEFAULT_REGION"] = reg;
  }
  if (prof !== "") {
    extra["AWS_PROFILE"] = prof;
  }
  return extra;
}

/**
 * On Windows the CLI prints in the system's own encoding: a name with other letters comes out damaged, or the
 * whole command fails.
 */
export const AWS_OUTPUT_ENCODING = { AWS_CLI_OUTPUT_ENCODING: "UTF-8" };

/**
 * Spawn `aws <args> --output json` with the resolved AWS credential env scoped
 * via `extensionProcessEnv` (invariant I1). Returns `{ ok, text }` — `ok` is the
 * exit-zero flag, `text` the captured stdout. Returns `{ ok: false, text: "" }`
 * when no usable credentials are present (no spawn). Never throws past this
 * boundary — on `!ok` the caller decides whether the run failed.
 */
export async function awsCliJson(
  ctx: SyncContext,
  args: string[],
  timeoutMs?: number,
  {
    credentials,
    ...limits
  }: Pick<SpawnCaptureOptions, "maxStdoutBytes" | "signal"> & {
    /** What `awsCredentialsExtra` gave earlier, for commands that must share one credential. */
    readonly credentials?: Readonly<Record<string, string>>;
  } = {},
): Promise<{ ok: boolean; text: string; stderr?: string }> {
  const extra = credentials ?? (await awsCredentialsExtra(ctx));
  if (extra === null) {
    return { ok: false, text: "" };
  }
  // `spawnCapture`, not `Bun.spawn`: the Gateway runs detached, so on Windows every
  // console-subsystem child gets a NEW console and a visible window. `cloudwatch` and
  // `sagemaker` spawn one of these PER INDEXED ITEM via `runAwsCliPaginatedWalk`, so the
  // unhidden version flashed dozens of windows per sync tick. See `platform/spawn-capture.ts`.
  const r = await spawnCapture(["aws", ...args, "--output", "json"], {
    env: extensionProcessEnv({
      ...cliEnvFor("aws", process.env),
      ...AWS_OUTPUT_ENCODING,
      ...extra,
    }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...limits,
  });
  // `stderr` only when the CLI wrote one, so callers comparing a plain result are unaffected.
  return r.stderr === ""
    ? { ok: r.ok, text: r.stdout }
    : { ok: r.ok, text: r.stdout, stderr: r.stderr };
}

export interface AwsAnswer {
  readonly ok: boolean;
  readonly text: string;
  readonly stderr?: string;
}

export interface AwsLimits {
  readonly timeoutMs: number;
  readonly maxStdoutBytes: number;
}

export type AwsCall = (args: string[], limits: AwsLimits) => Promise<AwsAnswer>;

/** Every command of a run uses `credentials`: one stored in mid-run could be of another account. */
export function awsCallOf(
  ctx: SyncContext,
  signal: AbortSignal,
  credentials: Readonly<Record<string, string>>,
): AwsCall {
  return (args, { timeoutMs, maxStdoutBytes }) =>
    awsCliJson(ctx, args, timeoutMs, { maxStdoutBytes, signal, credentials });
}

/** A download or a listing call that has not finished after this long is killed and counts as failed. */
export const AWS_CLI_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Removes a temp directory, trying three times about 100 ms apart (Windows holds a just-closed file for a moment,
 * EBUSY) and then giving up quietly: a leftover temp directory must never replace a result or throw.
 */
export async function removeTempDir(
  dir: string,
  rm: (p: string, o: { recursive: boolean; force: boolean }) => void = rmSync,
  pauseMs = 100,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      rm(dir, { recursive: true, force: true });
      return;
    } catch {
      if (attempt < 2) await Bun.sleep(pauseMs); // NOSONAR S9382: a retry: each attempt waits for the pause after the previous one
    }
  }
}

/** The most one S3 object may be, downloaded to disk (a larger export is refused, never read into memory). */
export const AWS_DOWNLOAD_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Download one S3 object with `aws s3 cp <url> <tmpfile>` and return its bytes. The bytes never pass through
 * UTF-8 stdout capture (a gzip file would be corrupted); the temp file lives in its own fresh directory and is
 * removed in `finally`. `extra` is the scoped credential env from {@link awsCredentialsExtra} (invariant I1: the
 * child env goes through `extensionProcessEnv`). Never throws: a missing CLI, a non-zero exit, an over-size
 * object or an unreadable file is `{ ok: false }`.
 */
export async function awsCliDownload(
  s3Url: string,
  extra: Record<string, string>,
  timeoutMs: number = AWS_CLI_TIMEOUT_MS,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false }> {
  let dir: string | null = null;
  try {
    dir = mkdtempSync(join(tmpdir(), "nimbus-aws-dl-"));
    const file = join(dir, `${randomUUID()}.bin`);
    const r = await spawnCapture(["aws", "s3", "cp", s3Url, file, "--only-show-errors"], {
      env: extensionProcessEnv({ ...cliEnvFor("aws", process.env), ...extra }),
      timeoutMs,
    });
    if (!r.ok) return { ok: false };
    const f = Bun.file(file);
    if (f.size > AWS_DOWNLOAD_MAX_BYTES) return { ok: false };
    return { ok: true, bytes: await f.bytes() };
  } catch {
    return { ok: false };
  } finally {
    if (dir !== null) await removeTempDir(dir);
  }
}

// ---------------------------------------------------------------------------
// Shared single-pass paginated AWS-CLI walk (cloudwatch, sagemaker, …)
// ---------------------------------------------------------------------------

/** Injectable AWS-CLI runner — defaults to {@link awsCliJson}; tests pass a stub. */
export type RunAwsCli = (
  ctx: SyncContext,
  args: string[],
) => Promise<{ ok: boolean; text: string; stderr?: string }>;

/** Parse CLI stdout as JSON, returning `undefined` on any parse error. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * {@link parseJson} for the reply to an `aws ... --output json` command that exited 0. The CLI prints
 * nothing at all when the response is `{}`, so empty output is an empty reply, not unreadable output.
 * Only the `aws` CLI does this.
 */
export function parseAwsReply(text: string): unknown {
  return text.trim() === "" ? {} : parseJson(text);
}

/** Read a non-empty string continuation token under `key` (e.g. `nextToken`/`NextToken`), else `null`. */
export function awsNextToken(parsed: unknown, key: string): string | null {
  const rec = asRecord(parsed);
  if (rec === undefined) {
    return null;
  }
  const tok = stringField(rec, key);
  return tok !== undefined && tok !== "" ? tok : null;
}

export { extractArray };

/** Mutable counters threaded through a paginated walk. */
export interface BaseWalkState {
  upserted: number;
  bytes: number;
  seen: number;
}

/**
 * Spec for {@link runAwsCliPaginatedWalk}. The connector supplies the list-page
 * argv, the continuation-token key + result-array key, the per-cycle item cap,
 * and a `processEntry` callback that enriches/maps/upserts one entry (mutating
 * the walk state's `upserted`/`bytes` as the hand-written connector bodies did).
 */
export interface AwsPaginatedWalkSpec<S extends BaseWalkState> {
  /** What a failed or unreadable first page is called in the connector's status: a literal. */
  readonly what: string;
  readonly ensureRunning: () => Promise<void>;
  /** Resolve credentials (or null → noop). Typically {@link awsCredentialsExtra}. */
  readonly loadCreds: () => Promise<unknown>;
  readonly pass1Cursor: () => string;
  readonly maxItems: number;
  readonly pageSize: number;
  /** Continuation-token key in the JSON response (`nextToken` / `NextToken`). */
  readonly tokenKey: string;
  /** Result-array key in the JSON response (`logGroups` / `Models`). */
  readonly arrayKey: string;
  readonly initialState: () => S;
  /** Build the list-page argv. `token` is null on the first page. */
  readonly buildPageArgs: (pageSize: number, token: string | null) => string[];
  /** Enrich + map + upsert one entry, mutating `state.upserted`/`state.bytes`. */
  readonly processEntry: (
    run: RunAwsCli,
    ctx: SyncContext,
    entry: unknown,
    now: number,
    state: S,
  ) => Promise<void>;
}

/**
 * One page's parsed answer, or null when the walk ends there. Only the first page fails the run; a
 * later one keeps what was read.
 */
function readWalkPage(
  what: string,
  page: number,
  res: Awaited<ReturnType<RunAwsCli>>,
): { readonly parsed: ReturnType<typeof parseAwsReply> } | null {
  if (!res.ok) {
    if (page === 0) throw awsCliFailed(what, res.stderr);
    return null;
  }
  const parsed = parseAwsReply(res.text);
  if (parsed === undefined && page === 0) throw notJson(what);
  return { parsed };
}

/**
 * Run a single-pass, token-paginated AWS-CLI walk: ensure-running → load creds
 * (noop if absent) → page through the list call (a failed or unreadable first
 * page fails the run; a later-page failure breaks) → for each entry up to
 * `maxItems`, delegate to `processEntry` → pass-1 success. Byte/upsert accounting
 * is owned by `state`, threaded exactly as the hand-written connector `sync()`
 * bodies did. Per-item enrichment (and its own byte accounting + caps) lives in
 * the connector's `processEntry`.
 */
export async function runAwsCliPaginatedWalk<S extends BaseWalkState>(
  ctx: SyncContext,
  cursor: string | null,
  run: RunAwsCli,
  spec: AwsPaginatedWalkSpec<S>,
): Promise<SyncResult> {
  const t0 = performance.now();
  await spec.ensureRunning();

  const creds = await spec.loadCreds();
  if (creds === null) {
    return syncNoopResult(cursor, t0);
  }

  const now = Date.now();
  const state = spec.initialState();
  let token: string | null = null;
  let page = 0;

  while (state.seen < spec.maxItems) {
    const args = spec.buildPageArgs(spec.pageSize, token);
    const res = await run(ctx, args);
    state.bytes += res.text.length;
    const answer = readWalkPage(spec.what, page, res);
    if (answer === null) {
      break;
    }
    const { parsed } = answer;
    for (const entry of extractArray(parsed, spec.arrayKey)) {
      if (state.seen >= spec.maxItems) {
        break;
      }
      state.seen += 1;
      await spec.processEntry(run, ctx, entry, now, state); // NOSONAR S9382: processEntry may spawn an `aws` CLI child per entry and reads/mutates the shared walk state; sequential keeps at most one child in flight, not a page-sized burst
    }
    token = awsNextToken(parsed, spec.tokenKey);
    page += 1;
    if (token === null) {
      break;
    }
  }

  return syncPassCursorSuccess(t0, state.bytes, spec.pass1Cursor(), state.upserted);
}
