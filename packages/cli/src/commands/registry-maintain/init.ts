/** `maintain init`: a new registry folder, or the GitHub repository that hosts one. */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  emptyIndex,
  publisherKeyFingerprint,
  type RegistryIndex,
  signIndex,
} from "@nimbus-dev/registry-format";
import { encodeBase64, generateEd25519Keypair } from "../../lib/extension-signing.ts";
import {
  httpsUrl,
  isSameOrInside,
  type MaintainBuild,
  MaintainError,
  type MaintainIo,
  type ParsedArgs,
  parseArgs,
  resolveActionPin,
  resolveDefaultBranch,
  SITE_FILES,
  writeKeyFile,
  writeRootKey,
} from "../../lib/maintain-shared.ts";
import { writeIndexAtomic } from "../../lib/registry-index.ts";
import { ownerNextSteps, registryReadme } from "../registry-templates/readme.ts";
import {
  type ActionPin,
  registryCheckWorkflow,
  registryLivenessWorkflow,
  registrySignWorkflow,
} from "../registry-templates/workflows.ts";
import { keyPathOf, livenessKeyPathOf } from "./owned-index.ts";

/** Options that only mean something with `--github`. */
const GITHUB_ONLY = [
  "--liveness-key",
  "--action-ref",
  "--site",
  "--default-branch",
  "--no-publisher-namespace",
] as const;

/** Everything `init --github` will write, decided and checked before the key is generated. */
interface GithubPlan {
  pin: ActionPin;
  site: string;
  defaultBranch: string;
  /** Where the liveness private key goes: outside both folders, and not the root key's file. */
  livenessKeyPath: string;
  /** Main-branch files, relative to `<dir>` (`/`-separated), with their contents. */
  mainFiles: ReadonlyArray<readonly [string, string]>;
  configText: string;
}

/** The liveness key's file, refused when it could be pushed to GitHub or would clobber another key. */
function assertLivenessKeyPath(
  p: ParsedArgs,
  dir: string,
  site: string,
  keyPath: string,
  force: boolean,
): string {
  const livenessKeyPath = livenessKeyPathOf(p);
  for (const folder of [dir, site]) {
    if (isSameOrInside(livenessKeyPath, folder)) {
      throw new MaintainError(
        `the liveness key ${livenessKeyPath} would be inside ${folder}, which is pushed to GitHub; keep it outside the registry folders (the default is ~/.nimbus/registry-liveness-key)`,
      );
    }
  }
  if (resolve(livenessKeyPath) === resolve(keyPath)) {
    throw new MaintainError(
      `--liveness-key ${livenessKeyPath} is the root key's file; the liveness key must be a different key in a different file`,
    );
  }
  if (!force && existsSync(livenessKeyPath)) {
    throw new MaintainError(`refusing to overwrite ${livenessKeyPath} without --force`);
  }
  return livenessKeyPath;
}

/** Refuses when any file `init --github` would write already exists (without `--force`). */
function assertTargetsFree(
  dir: string,
  site: string,
  mainFiles: ReadonlyArray<readonly [string, string]>,
): void {
  const targets = [
    ...mainFiles.map(([rel]) => join(dir, ...rel.split("/"))),
    join(site, "index.json"),
    join(site, "nimbus-registry.json"),
    ...SITE_FILES.map(([rel]) => join(site, rel)),
  ];
  const taken = targets.find((t) => existsSync(t));
  if (taken !== undefined) {
    throw new MaintainError(`${taken} exists; refusing to overwrite without --force`);
  }
}

function planGithubInit(
  p: ParsedArgs,
  dir: string,
  keyPath: string,
  build: MaintainBuild,
  force: boolean,
): GithubPlan {
  const pin = resolveActionPin(p, build);
  const defaultBranch = resolveDefaultBranch(p);
  const site = p.options.get("--site") ?? `${resolve(dir)}-site`;
  if (isSameOrInside(site, dir) || isSameOrInside(dir, site)) {
    throw new MaintainError(
      `--site ${site} overlaps ${dir}; the site goes to the gh-pages branch and <dir> to the main branch, so neither folder may hold the other`,
    );
  }
  for (const folder of [dir, site]) {
    if (isSameOrInside(keyPath, folder)) {
      throw new MaintainError(
        `the root key ${keyPath} would be inside ${folder}, which is pushed to GitHub; keep it outside the registry folders (the default is ~/.nimbus/registry-key)`,
      );
    }
  }
  const livenessKeyPath = assertLivenessKeyPath(p, dir, site, keyPath, force);
  if (existsSync(join(dir, "index.json"))) {
    throw new MaintainError(
      `${join(dir, "index.json")} exists; a --github registry's main branch never holds a signed index (it lives on gh-pages): remove it first`,
    );
  }
  const requirePublisherNamespace = !p.flags.has("--no-publisher-namespace");
  const configText = `${JSON.stringify({ format: 1, requirePublisherNamespace }, null, 2)}\n`;
  const mainFiles: Array<readonly [string, string]> = [
    [".github/workflows/registry-check.yml", registryCheckWorkflow(pin, defaultBranch)],
    [".github/workflows/registry-liveness.yml", registryLivenessWorkflow(pin, defaultBranch)],
    [".github/workflows/registry-sign.yml", registrySignWorkflow(pin, defaultBranch)],
    ["nimbus-registry.json", configText],
    ["README.md", registryReadme({ requirePublisherNamespace, defaultBranch })],
    ["extensions/.gitkeep", ""],
    // Package bytes are hashed and signed: git must never rewrite their line endings.
    ["extensions/.gitattributes", "* -text\n"],
  ];
  if (!force) assertTargetsFree(dir, site, mainFiles);
  return { pin, site, defaultBranch, livenessKeyPath, mainFiles, configText };
}

function writeGithubRegistry(dir: string, plan: GithubPlan, index: RegistryIndex): void {
  for (const [rel, text] of plan.mainFiles) {
    const path = join(dir, ...rel.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  mkdirSync(plan.site, { recursive: true });
  writeIndexAtomic(plan.site, index);
  writeFileSync(join(plan.site, "nimbus-registry.json"), plan.configText);
  for (const [rel, text] of SITE_FILES) writeFileSync(join(plan.site, rel), text);
}

/** Refuses the flags only `--github` takes, and an existing index, for a plain `init`. */
function assertPlainInit(p: ParsedArgs, dir: string, force: boolean): void {
  const stray = GITHUB_ONLY.find((o) => p.options.has(o) || p.flags.has(o));
  if (stray !== undefined) throw new MaintainError(`${stray} needs --github`);
  if (existsSync(join(dir, "index.json")) && !force) {
    throw new MaintainError(
      `${join(dir, "index.json")} exists; refusing to overwrite without --force`,
    );
  }
}

/** What `init` tells the owner once everything is written. */
function printInitResult(
  io: MaintainIo,
  r: {
    dir: string;
    index: RegistryIndex;
    rootFingerprint: string;
    keyPath: string;
    plan: GithubPlan | undefined;
    livenessFingerprint: string | undefined;
  },
): void {
  const { dir, index, rootFingerprint, keyPath, plan, livenessFingerprint } = r;
  if (plan === undefined) {
    io.stdout(`registry initialised in ${dir} (sequence 1)\n`);
  } else {
    io.stdout(`registry repository written to ${dir} (push it to main)\n`);
    io.stdout(`initial site written to ${plan.site} (sequence 1; push it as gh-pages)\n`);
  }
  io.stdout(`root key:    ${index.rootKey}\n`);
  io.stdout(`fingerprint: ${rootFingerprint}\n`);
  io.stdout(`key file:    ${keyPath} (keep it secret and backed up)\n`);
  if (plan !== undefined && livenessFingerprint !== undefined) {
    io.stdout(
      `liveness fingerprint: ${livenessFingerprint}\n` +
        `liveness key file:    ${plan.livenessKeyPath} (keep it secret and backed up)\n`,
    );
    io.stdout(`action pin:  ${plan.pin.commit} (Nimbus v${plan.pin.version})\n`);
    io.stdout("\n");
    io.stdout(
      ownerNextSteps({
        dir,
        site: plan.site,
        keyPath,
        livenessKeyPath: plan.livenessKeyPath,
        defaultBranch: plan.defaultBranch,
      }),
    );
  }
}

export async function maintainInit(
  args: string[],
  io: MaintainIo,
  build: MaintainBuild,
): Promise<void> {
  const p = parseArgs(
    args,
    ["--key", "--liveness-key", "--action-ref", "--site", "--default-branch", "--report-url"],
    ["--force", "--github", "--no-publisher-namespace"],
  );
  const reportUrlOpt = p.options.get("--report-url");
  const reportUrl = reportUrlOpt === undefined ? undefined : httpsUrl(reportUrlOpt, "--report-url");
  const dir = p.positional[0];
  if (dir === undefined || p.positional.length !== 1) throw new MaintainError("init needs <dir>");
  const force = p.flags.has("--force");
  const keyPath = keyPathOf(p);
  const plan = p.flags.has("--github") ? planGithubInit(p, dir, keyPath, build, force) : undefined;
  if (plan === undefined) assertPlainInit(p, dir, force);
  const { privkey, pubkey } = generateEd25519Keypair();
  writeRootKey(keyPath, privkey, force);
  // Only a --github registry has a scheduled job that signs with a liveness key.
  const liveness = plan === undefined ? undefined : generateEd25519Keypair();
  if (plan !== undefined && liveness !== undefined) {
    writeKeyFile(plan.livenessKeyPath, liveness.privkey, force);
  }
  const index = await signIndex(
    {
      ...emptyIndex(encodeBase64(pubkey)),
      ...(reportUrl === undefined ? {} : { reportUrl }),
      ...(liveness === undefined ? {} : { livenessKey: encodeBase64(liveness.pubkey) }),
    },
    privkey,
  );
  if (plan === undefined) {
    mkdirSync(join(dir, "extensions"), { recursive: true });
    writeIndexAtomic(dir, index);
  } else {
    writeGithubRegistry(dir, plan, index);
  }
  printInitResult(io, {
    dir,
    index,
    rootFingerprint: publisherKeyFingerprint(encodeBase64(pubkey)),
    keyPath,
    plan,
    livenessFingerprint:
      liveness === undefined ? undefined : publisherKeyFingerprint(encodeBase64(liveness.pubkey)),
  });
}
