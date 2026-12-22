#!/usr/bin/env bun

/**
 * audit:release-staleness — the P2 Release Train gate. Reads three version
 * "heads" for each train in .github/release-train.json (intended = release-please
 * manifest, published = latest GitHub Release with its SHA256SUMS asset,
 * distributed = each channel's live version) and fails when a channel lags the
 * published release past graceHours, or when a release phantoms. All reads are
 * public gh calls; fail-soft locally, strict in CI. See docs/infrastructure-roadmap.md § P2.
 */

import { isStrict, runGh, strictSkip } from "./_gh-audit.ts";
import { ageHours, decideExit, type EdgeResult } from "./_release-train-core.ts";
import { evaluatePackage } from "./_release-train-dep.ts";
import { readChannel } from "./check-release-staleness/channel-reads.ts";
import { type ChannelReading, evaluateTrain } from "./check-release-staleness/evaluate-train.ts";
import {
  readConsumer,
  readIntended,
  readNpmLatest,
  readPublished,
  readTaggedRelease,
} from "./check-release-staleness/release-reads.ts";
import { loadTrainManifest } from "./check-release-staleness/train-manifest.ts";

// The primitives live in the leaf core module (so the Phase 2 dependency readers
// can share them without an import cycle), but they are re-exported here so this
// module path stays the single entry point for the gate's callers and tests.
export {
  ageHours,
  compareSemver,
  decideExit,
  type EdgeResult,
  type EdgeVerdict,
  type PublishedRelease,
  type ReleaseInfo,
  stripV,
} from "./_release-train-core.ts";
export { readServedLinuxChannel } from "./check-release-staleness/channel-reads.ts";
export {
  parseBrewVersion,
  parseLinuxVersion,
  parseScoopVersion,
  resolveWingetCoverage,
  selectPublished,
  wingetDirPath,
} from "./check-release-staleness/channel-versions.ts";
export {
  type ChannelReading,
  evaluateTrain,
  type TrainEvalInput,
} from "./check-release-staleness/evaluate-train.ts";
export {
  type ChannelSpec,
  type ConsumerSpec,
  loadTrainManifest,
  type PackageSpec,
  type TrainManifest,
  type TrainSpec,
} from "./check-release-staleness/train-manifest.ts";

if (import.meta.main) {
  const strict = isStrict(process.argv.slice(2), process.env);
  const label = "audit:release-staleness";

  // Reachability probe (mirrors cla-coverage): one public read. If gh/network is
  // unavailable at all, soft-skip locally / red in strict.
  const probe = runGh(["gh", "api", "repos/nimbus-agent/Nimbus", "--jq", ".name"]);
  if (!probe.ok) {
    const outcome = strictSkip(label, strict);
    if (outcome.code === 1) console.error(outcome.message);
    else console.warn(outcome.message);
    process.exit(outcome.code);
  }

  const manifest = loadTrainManifest(
    await Bun.file(new URL("../../.github/release-train.json", import.meta.url)).text(),
  );

  const allResults: EdgeResult[] = [];
  for (const train of manifest.trains) {
    const { intended, intendedBumpAgeHours } = readIntended(train);
    const published = readPublished(train);
    const publishedAgeHours = published ? ageHours(published.publishedAt) : null;
    // One at a time: the other reads block the event loop, which could run out the served
    // index's timeout while its response was waiting to be processed.
    const channels: ChannelReading[] = [];
    for (const ch of train.channels) {
      channels.push(await readChannel(ch, published?.version ?? null));
    }

    allResults.push(
      ...evaluateTrain({
        name: train.name,
        intended,
        intendedBumpAgeHours,
        published,
        publishedAgeHours,
        channels,
        graceHours: manifest.graceHours,
      }),
    );
  }

  for (const pkg of manifest.packages) {
    const latest = await readNpmLatest(pkg.npm);
    const taggedRelease = readTaggedRelease(pkg);
    const consumers = pkg.consumers.map((c) => readConsumer(c, pkg.npm));

    allResults.push(
      ...evaluatePackage({
        name: pkg.name,
        npm: pkg.npm,
        taggedRelease: taggedRelease.release,
        taggedReleaseAgeHours: taggedRelease.release
          ? ageHours(taggedRelease.release.publishedAt)
          : null,
        taggedReleaseListStatus: taggedRelease.status,
        latest,
        latestAgeHours: latest ? ageHours(latest.publishedAt) : null,
        consumers,
        graceHours: manifest.graceHours,
      }),
    );
  }

  const out = decideExit(allResults, strict);
  for (const m of out.messages) (m.startsWith("::error::") ? console.error : console.warn)(m);
  if (out.code === 0) {
    const current = allResults.filter((r) => r.verdict === "ok").length;
    console.log(`${label}: OK (${current} edges current)`);
  }
  process.exit(out.code);
}
