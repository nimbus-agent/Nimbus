import { bytesToHex } from "@noble/hashes/utils.js";
import { newDecoy } from "../decoy.ts";
import { honeytokenHash, setActiveHoneytokens } from "../match.ts";
import {
  bindHoneytokenSink,
  flushHoneytokenSightings,
  type HoneytokenSighting,
} from "../report.ts";

/** One decoy of each kind, active in this process, and what was reported about them. */
export interface PlantedForTest {
  readonly github: string;
  readonly awsSecret: string;
  readonly sightings: () => HoneytokenSighting[];
}

export function plantForTest(): PlantedForTest {
  const salt = new Uint8Array(32).fill(3);
  const github = newDecoy("github");
  const aws = newDecoy("aws");
  const registered = (id: string, values: typeof github) =>
    values.map((v) => ({
      hash: bytesToHex(honeytokenHash(salt, v.value)),
      honeytokenId: id,
      part: v.part,
    }));
  setActiveHoneytokens(salt, [...registered("gh", github), ...registered("aw", aws)]);
  const seen: HoneytokenSighting[] = [];
  bindHoneytokenSink((s) => seen.push(...s));
  return {
    github: github[0]?.value ?? "",
    awsSecret: aws[1]?.value ?? "",
    sightings: () => {
      flushHoneytokenSightings();
      return seen;
    },
  };
}

export function unplantForTest(): void {
  setActiveHoneytokens(undefined);
  bindHoneytokenSink(undefined);
}
