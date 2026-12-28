/** `maintain add`: validate one package and sign it into the index. */

import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  judgeScoreEntry,
  type PublishVerdict,
  packExtensionDir,
  parseRegistryConfig,
  publisherAfterPublish,
  type RegistryConfig,
  type RegistryIndex,
  readScores,
  type ScoreDecision,
  type Scores,
  trustStatementId,
  validatePublish,
} from "@nimbus-dev/registry-format";
import {
  loadSeed,
  MaintainError,
  type MaintainIo,
  type ParsedArgs,
  parseArgs,
} from "../../lib/maintain-shared.ts";
import { buildPublishCandidate, DEFAULT_REGISTRY_CONFIG } from "../../lib/publish-candidate.ts";
import { rmDirWithRetry } from "../../lib/rm-dir-with-retry.ts";
import { admitAllStatements, readStatementArgs } from "../../lib/statement-files.ts";
import { stripControlChars } from "../../lib/strip-control-chars.ts";
import { keyPathOf, loadOwnedIndex, resign } from "./owned-index.ts";

/**
 * Opens `source` ONCE and does the type check and the read through that descriptor, so nothing can be
 * swapped between a check and a use of the path. Returns the file's bytes, or `undefined` for a
 * directory (which the packer walks). A symlink is refused where the OS can refuse it at open
 * (`O_NOFOLLOW`, POSIX); Windows has no such flag, and there the source is the maintainer's own local
 * path, so a link is followed.
 */
function readSourceFile(source: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(source, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new MaintainError(`${source} is a symlink; refusing`);
    if (code === "ENOENT") throw new MaintainError(`${source} does not exist`);
    if ((code === "EISDIR" || code === "EPERM" || code === "EACCES") && isDirectory(source)) {
      return undefined; // Windows cannot open a directory as a file
    }
    throw new MaintainError(`${source} cannot be read`);
  }
  try {
    if (fstatSync(fd).isDirectory()) return undefined;
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** `<dir>/nimbus-registry.json` when present; absent means today's rules (no namespace required). */
function readRegistryConfig(dir: string): RegistryConfig {
  const path = join(dir, "nimbus-registry.json");
  if (!existsSync(path)) return DEFAULT_REGISTRY_CONFIG;
  return parseRegistryConfig(readFileSync(path));
}

/** The `--statement` files admitted into `index`; a file it cannot admit refuses the add. */
function admitStatementArgs(index: RegistryIndex, paths: readonly string[]) {
  try {
    return admitAllStatements(index, readStatementArgs(paths));
  } catch (e) {
    throw new MaintainError((e as Error).message);
  }
}

/** One line, with no control character, however hostile the text: for anything from a file. */
function oneSafeLine(text: string): string {
  return stripControlChars(text).replaceAll(/[\u2028\u2029]/g, " ");
}

/**
 * The `--scores` file, read once and before the source package is touched. The file is the owner's
 * input but its content is untrusted, and so is its path in a message: nothing is printed raw.
 */
function readScoresArg(p: ParsedArgs): Scores | undefined {
  const path = p.options.get("--scores");
  if (path === undefined) return undefined;
  try {
    return readScores(path);
  } catch (e) {
    throw new MaintainError(oneSafeLine(e instanceof Error ? e.message : String(e)));
  }
}

/** The version entry `maintain add` signs: the fixed fields, then a score and a baseline if decided. */
function versionEntry(
  v: PublishVerdict,
  rel: string,
  decision: Extract<ScoreDecision, { ok: true }>,
) {
  return {
    channel: v.channel,
    name: v.name,
    manifest: `${rel}/manifest.json`,
    manifestSha256: v.manifestSha256,
    package: `${rel}/package.tgz`,
    packageSha256: v.packageSha256,
    packageSizeBytes: v.packageSizeBytes,
    entryHash: v.entryHash,
    publishedAt: new Date().toISOString(),
    ...(decision.quality === undefined ? {} : { quality: decision.quality }),
    ...(decision.baseline === undefined ? {} : { baseline: decision.baseline }),
  };
}

/** `, quality N/100` and `, baseline passed|failed`, each only when that field was signed. */
function scoreSummary(decision: Extract<ScoreDecision, { ok: true }>): string {
  const quality = decision.quality === undefined ? "" : `, quality ${decision.quality.score}/100`;
  if (decision.baseline === undefined) return quality;
  return `${quality}, baseline ${decision.baseline.passed ? "passed" : "failed"}`;
}

/**
 * What the `--scores` file says about this version, decided before the first write so a refusal
 * leaves the folder untouched. A refusal throws; an ignored baseline is a one-line notice.
 */
function decideScore(
  scores: Scores | undefined,
  v: PublishVerdict,
  io: MaintainIo,
): Extract<ScoreDecision, { ok: true }> {
  const decision = judgeScoreEntry(scores, v);
  if (!decision.ok) {
    throw new MaintainError(
      `refusing to add ${v.id}@${v.version}: ${oneSafeLine(decision.reason)}`,
    );
  }
  if (decision.baselineIgnored !== undefined) {
    io.stdout(`${v.id}@${v.version}: ${oneSafeLine(decision.baselineIgnored)}\n`);
  }
  return decision;
}

export async function maintainAdd(args: string[], io: MaintainIo): Promise<void> {
  const p = parseArgs(args, ["--key", "--channel", "--scores"], [], ["--statement"]);
  const [dir, source] = p.positional;
  if (dir === undefined || source === undefined || p.positional.length !== 2) {
    throw new MaintainError("add needs <dir> <package.tgz|extension-dir>");
  }
  const channel = p.options.get("--channel") ?? "stable";
  if (channel !== "stable" && channel !== "beta") {
    throw new MaintainError("--channel must be stable or beta");
  }
  const scores = readScoresArg(p);
  const seed = loadSeed(keyPathOf(p));
  const index = loadOwnedIndex(dir, seed);
  // Statements first: a rotation and the first version signed by the new key are added together.
  const admission = admitStatementArgs(index, p.lists.get("--statement") ?? []);
  const fileBytes = readSourceFile(source);

  const work = mkdtempSync(join(tmpdir(), "nimbus-registry-add-"));
  try {
    // The package is read ONCE. A file source is copied into the private work dir from that single
    // read; from then on inspection, hashing and the registry copy all use that private copy, never
    // `source` again, so what was validated is exactly what is published.
    const tgz = join(work, "package.tgz");
    if (fileBytes === undefined) {
      await packExtensionDir(source, tgz);
    } else {
      writeFileSync(tgz, fileBytes, { flag: "wx" });
    }
    if (statSync(tgz).size === 0) throw new MaintainError("package size is out of range");
    // The signed index was verified by `loadOwnedIndex` above; the validator trusts it.
    const config = readRegistryConfig(dir);
    const candidate = await buildPublishCandidate(tgz, work, channel);
    const v = await validatePublish(candidate, admission.index, config, work);
    const existing = index.extensions[v.id];

    const decision = decideScore(scores, v, io);

    const rel = `extensions/${v.id}/${v.version}`;
    const destDir = join(dir, "extensions", ...v.id.split("/"), v.version);
    mkdirSync(destDir, { recursive: true });
    writeFileSync(join(destDir, "manifest.json"), candidate.manifestBytes);
    writeFileSync(join(destDir, "package.tgz"), candidate.packageBytes);

    const entry = versionEntry(v, rel, decision);
    const next = await resign(dir, seed, admission.index, {
      ...index.extensions,
      [v.id]: {
        publisher: publisherAfterPublish(existing, v.publisher),
        versions: { ...existing?.versions, [v.version]: entry },
      },
    });
    const statements = admission.admitted.map(
      (s) => ` statement ${trustStatementId(s).slice(0, 12)}`,
    );
    io.stdout(
      `added ${v.id}@${v.version} (${channel})${statements.join(",")}${scoreSummary(decision)}; sequence ${String(next.sequence)}\n`,
    );
  } finally {
    rmDirWithRetry(work, { attempts: 3, delayMs: 100 });
  }
}
