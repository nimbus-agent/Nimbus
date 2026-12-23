/** Why a step has no answer, or not a whole one. Fixed sentences: they are stored and shown. */
export const GAPS = {
  unreachable: (from: string) => `${from} could not be reached`,
  status: (from: string, status: number) => `${from} answered ${String(status)}`,
  tooLarge: (from: string) => `an answer from ${from} is larger than this reads`,
  unreadable: (from: string) => `an answer from ${from} could not be read`,
  otherHost: (host: string) =>
    `GitHub keeps this on a host this release does not know (${host}); nothing was read from it`,
  noRepository: "GitHub does not show this repository to the stored token",
  noRelease: "no published release",
  noDefaultBranch: "GitHub names no default branch",
  changesRefused:
    "GitHub does not give this repository's dependency changes (a private repository without Advanced Security, a fork, or the dependency graph is off)",
  notComparable: "GitHub could not compare the release with the default branch",
  changesCut: "the list of dependency changes is cut short",
  packagesRefused:
    "GitHub does not give this repository's package list (no access, or the dependency graph is off)",
  packagesPending: "GitHub is still preparing the package list; it is asked again on the next run",
  packagesCut: (left: number) => `${String(left)} more packages were not read`,
  filesCut: (left: number) => `${String(left)} more release files were not checked`,
  filesWithoutDigest: (count: number) =>
    `${String(count)} release files have no digest at GitHub, so they cannot be checked`,
  filesUnread: (count: number, why: string) =>
    `${String(count)} release files could not be checked (${why})`,
  attestationsRefused: "GitHub does not show this repository's attestations to the stored token",
  cannotVerify: "this build cannot verify signatures",
  versionsLeft: (left: number) => `${String(left)} package versions are asked on a later run`,
  registryRecord: "the request could not be recorded, so npm and PyPI were not asked",
} as const;

/** Ends a step. What the step stored before stays. */
export class StepGap extends Error {
  constructor(readonly gap: string) {
    super(gap);
    this.name = "StepGap";
  }
}

/** The answer itself is no use, although the service works: asking for something else may help. */
export class AnswerGap extends StepGap {}
