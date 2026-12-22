/** Version of the extension-registry format rules this package implements. */
export const REGISTRY_FORMAT_VERSION = 1;

export {
  type AuthorField,
  type AuthorMetadataView,
  assertAuthorMetadata,
  authorMetadataView,
  type FundingEntry,
  isFundingUrl,
  MAX_FUNDING_ENTRIES,
  MAX_FUNDING_LABEL_CHARS,
  MAX_FUNDING_URL_CHARS,
  MAX_LICENSE_CHARS,
  readManifestFunding,
  readManifestLicense,
} from "./author-metadata.ts";
export {
  MAX_ENTRY_COUNT,
  MAX_EVAL_CASES,
  MAX_EVAL_INPUT_BYTES,
  MAX_EVAL_JSON_DEPTH,
  MAX_EVAL_REPLY_BYTES,
  MAX_EVAL_SUITE_FILE_BYTES,
  MAX_EVAL_SUITES,
  MAX_MANIFEST_BYTES,
  MAX_PACKAGE_BYTES,
  MAX_ROLE_PACK_DEFAULTS_BYTES,
  MAX_ROLE_PACK_MANIFEST_BYTES,
  MAX_UNPACKED_BYTES,
} from "./caps.ts";
export { codeUnitCompare } from "./code-unit-compare.ts";
export { parseContractVersions } from "./contract-versions.ts";
export { RegistryError, type RegistryErrorCode } from "./errors.ts";
export {
  EVAL_BASELINE_FAILURES,
  EVAL_BASELINE_SCORER_VERSION,
  type EvalBaseline,
  type EvalBaselineDocument,
  type EvalBaselineFailure,
  judgeToolDefinitions,
  MAX_EVAL_BASELINE_TOOLS,
  parseEvalBaseline,
  parseEvalBaselineDocument,
  readVersionBaseline,
  type VersionBaseline,
} from "./eval-baseline.ts";
export {
  parseEvalQuality,
  readVersionQuality,
  type VersionQuality,
} from "./eval-quality.ts";
export {
  buildRecordedSuite,
  EVAL_RECORD_INPUTS_FORMAT,
  EVAL_RECORD_SKIP_REASONS,
  type EvalRecordDocument,
  type EvalRecordInput,
  type EvalRecordInputs,
  type EvalRecordSkip,
  MAX_EVAL_RECORD_INPUTS_BYTES,
  parseEvalRecordDocument,
  parseEvalRecordInputs,
  type RecordedSuite,
  serialiseEvalSuite,
} from "./eval-record.ts";
export {
  type EvalRoleDocument,
  parseEvalReport,
  parseEvalRoleDocument,
} from "./eval-role-document.ts";
export {
  EVAL_SCORER_VERSION,
  type EvalCaseOutcome,
  type EvalQuality,
  type EvalReply,
  type EvalReport,
  type EvalRubricTally,
  jsonDeepEqual,
  judgeCase,
  matchesJsonPattern,
  resolveJsonPointer,
  scoreEval,
} from "./eval-score.ts";
export {
  EVAL_RUBRIC_KINDS,
  EVAL_SUITE_FORMAT,
  EVALS_DIR,
  type EvalCase,
  type EvalExpect,
  type EvalRubricKind,
  type EvalSuite,
  evalSuitesFromFiles,
  isEvalSuiteFile,
  jsonDepth,
  loadEvalSuites,
  parseEvalSuite,
  parseEvalSuites,
  readEvalPackageFiles,
} from "./eval-suite.ts";
export { BASELINE_KEYS, isExtensionBaselineEnvKey } from "./extension-env.ts";
export {
  assertCanonicalExtensionId,
  assertPublishableExtensionId,
  assertSafeExtensionId,
  deriveExtensionServiceId,
  EXTENSION_SERVICE_ID_PATTERN,
  findServiceIdPrefixCollision,
  MAX_EXTENSION_ID_LENGTH,
} from "./extension-id.ts";
export { publisherKeyFingerprint } from "./fingerprint.ts";
export {
  canonicalKeyBytes,
  isValidSemver,
  MAX_INDEX_BYTES,
  parseRegistryIndex,
  type RegistryChannel,
  type RegistryExtensionEntry,
  type RegistryIndex,
  type RegistryPackEntry,
  type RegistryPacksRead,
  type RegistryPackVersionEntry,
  type RegistryVersionEntry,
  readRegistryLivenessKey,
  readRegistryPacks,
  readRegistryReportUrl,
  readRegistryStatements,
  registryIndexDigest,
  registryIndexSigningBytes,
  sameKeyBytes,
  verifyRegistryIndexPinned,
  verifyRegistryIndexSelf,
} from "./index-format.ts";
export { type InspectedPackage, inspectPackage } from "./inspect.ts";
export {
  LIVENESS_FILE,
  LIVENESS_TEST_FAILURES,
  type LivenessEntry,
  type LivenessEntryRead,
  type LivenessFile,
  type LivenessTestFailure,
  livenessDigest,
  livenessSigningBytes,
  MAX_LIVENESS_BYTES,
  NIMBUS_VERSION_RE,
  parseLivenessEntry,
  parseLivenessFile,
  readLivenessEntry,
  signLivenessFile,
  verifyLivenessFile,
} from "./liveness-file.ts";
export {
  CONNECTOR_ID_RE,
  DEFAULT_EXTENSION_ENTRY,
  type DependencySpec,
  type ExtensionCredentialDecls,
  type ExtensionKind,
  type ExtensionManifest,
  type ExtensionSyncManifest,
  extensionEntryRelPath,
  isCrossRegistryDependency,
  isReservedEnv,
  isStarterPack,
  OFFICIAL_REGISTRY_NAME,
  PUBLISHER_ID_RE,
  PUBLISHER_KEY_RE,
  parseExtensionManifestForRegistry,
  parseExtensionManifestJson,
  type RegistryParseResult,
} from "./manifest.ts";
export { nonOsiLicenseIds, OSI_LICENSE_IDS } from "./osi-licenses.ts";
export { packExtensionDir } from "./pack.ts";
export { isPackageFile, listPackageFiles, PACKAGE_MANIFEST_FILE } from "./package-set.ts";
export {
  DEFAULT_NETWORK_PORT,
  type FilesystemPermissions,
  type NetworkEntry,
  parseNetworkEntry,
  type SandboxPermissions,
  validateAndNormalizePermissions,
} from "./permissions-validator.ts";
export {
  type GhVerifyProvenance,
  MAX_PROVENANCE_BUNDLE_BYTES,
  type ProvenanceBundleRef,
  type ProvenanceRunner,
  provenanceBundlePath,
  provenanceFromGhVerify,
  provenanceMatching,
  provenanceNote,
  REPOSITORY_RE,
  readManifestRepository,
  readProvenanceBundleRef,
  readVersionProvenance,
  type VersionProvenance,
} from "./provenance.ts";
export {
  type AdmissionOptions,
  admitPublisherStatements,
  currentPublisherKeys,
  isPublisherKeyRevoked,
  MAX_REGISTRY_STATEMENTS,
  MAX_ROTATIONS_PER_PUBLISHER,
  type PublisherKeyStanding,
  publisherAfterPublish,
  publisherKeyStanding,
  type StatementAdmission,
  type StatementIndex,
} from "./publisher-statements.ts";
export { readAtMost } from "./read-at-most.ts";
export {
  alreadyCarried,
  assertFeedRequestSignable,
  assertRequestSignable,
  parseRegistryRequest,
  REQUEST_NAME_RE,
  type RegistryRequest,
  signFeedRequest,
  signRegistryRequest,
} from "./registry-requests.ts";
export {
  CONNECTOR_ID_SHAPE_RE,
  MAX_ROLE_PACK_CONNECTORS,
  MAX_ROLE_PACK_MEMBERS,
  MAX_ROLE_PACK_ROLES,
  parseRolePackManifest,
  parseRolePackManifestValue,
  ROLE_PACK_ID_RE,
  ROLE_TAG_RE,
  type RolePackManifest,
  rolePackDigest,
} from "./role-pack.ts";
export { ancestorsOf, type RotationEdge, successorsOf } from "./rotation-graph.ts";
export {
  judgeScoreEntry,
  MAX_SCORES_BYTES,
  readScores,
  type ScoreDecision,
  type Scores,
} from "./scores-file.ts";
export { compareVersionsDesc } from "./semver.ts";
export { emptyIndex, publicKeyFromSeed, signIndex, verifyIndexSignature } from "./sign.ts";
export {
  MAX_STATEMENTS_PER_DOCUMENT,
  MAX_TRUST_FEED_BYTES,
  parseTrustFeed,
  readStatementList,
  readTrustFeedStatements,
  type StatementsRead,
  signTrustFeed,
  type TrustFeed,
  trustFeedDigest,
  trustFeedSigningBytes,
  verifyTrustFeedPinned,
} from "./trust-feed.ts";
export {
  buildTrustFeed,
  emptyTrustFeed,
  FEED_CONFIG_FILE,
  FEED_PUBLISHERS_DIR,
  FEED_REQUESTS_DIR,
  FEED_STATEMENTS_DIR,
  type FeedPlan,
  type FeedSkip,
  type FeedSource,
  type FeedSourceFile,
  type PublisherEntry,
  parseFeedConfig,
  parsePublisherFile,
  planTrustFeed,
  TRUST_FEED_FILE,
} from "./trust-feed-build.ts";
export {
  type ExtensionTakedownStatement,
  isKnownStatementKind,
  type KeyRevokeStatement,
  type KeyRotateStatement,
  MAX_STATEMENT_REASON_CHARS,
  MAX_TAKEDOWN_VERSIONS,
  MAX_VERIFIED_KEYS,
  type PublisherVerifiedStatement,
  parseTrustStatement,
  type StatementSignerRole,
  signTrustStatement,
  TRUST_STATEMENT_KINDS,
  type TrustStatement,
  type TrustStatementKind,
  trustStatementId,
  trustStatementSigningBytes,
  type UnsignedTrustStatement,
  verifyTrustStatement,
} from "./trust-statement.ts";
export {
  effectiveRegistryConfig,
  type PublishCandidate,
  type PublishVerdict,
  parseRegistryConfig,
  type RegistryConfig,
  validatePublish,
} from "./validate-publish.ts";
