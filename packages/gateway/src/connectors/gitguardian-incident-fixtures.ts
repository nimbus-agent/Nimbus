// Fixtures shared by the GitGuardian incident mapping tests.
import { compareCodeUnits } from "../security/findings/normalize.ts";
import {
  type GitguardianOccurrenceFields,
  mapGitguardianIncidentToItem,
} from "./gitguardian-incident-mapping.ts";

export const US = "https://api.gitguardian.com/v1";
export const EU = "https://api.eu1.gitguardian.com/v1";
export const SYNCED = 1_700_000_000_000;

export const G2_KEYS = [
  "incident_id",
  "severity",
  "status",
  "validity",
  "secret_revoked",
  "occurrences_count",
  "regression",
  "detector",
  "detector_display_name",
  "detector_family",
  "date",
  "resolved_at",
  "ignored_at",
  "ignore_reason",
  "source_type",
  "source_full_name",
  "source_url",
  "file_path",
  "commit_sha",
  "occurrence_url",
  "occurrence_date",
  "occurrence_synced_count",
].sort(compareCodeUnits);

export function incident(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 4242,
    date: "2026-12-01T10:00:00Z",
    status: "TRIGGERED",
    severity: "High",
    validity: "valid",
    secret_revoked: false,
    occurrences_count: 3,
    regression: false,
    incident_name: "Generic High Entropy Secret in acme/pay",
    risk_score: "PLANT-risk",
    triggered_at: "PLANT-triggered",
    assignee_id: "PLANT-assignee-id",
    ignorer_id: "PLANT-ignorer-id",
    ignorer_api_token_id: "PLANT-ignorer-token-id",
    resolver_id: "PLANT-resolver-id",
    resolver_api_token_id: "PLANT-resolver-token-id",
    severity_rule_id: "PLANT-severity-rule-id",
    due_at: "PLANT-due",
    is_vaulted: "PLANT-vaulted",
    resolved_at: null,
    ignored_at: null,
    ignore_reason: null,
    assignee_email: "PLANT-assignee@example.com",
    gitguardian_url: "https://dashboard.gitguardian.com/workspace/1/incidents/4242",
    secret_hash: "PLANT-HASH-1",
    hmsl_hash: "PLANT-HMSL-2",
    secret_id: "PLANT-ID-3",
    share_url: "https://dashboard.gitguardian.com/share/PLANT-SHARE-4",
    matches: [{ name: "PLANT-MATCH-5" }],
    feedback_list: [{ comment: "PLANT-6" }],
    secret_value: "PLANT-7",
    author_info: { name: "PLANT-8" },
    secret_presence: "PLANT-presence",
    custom_tags: ["PLANT-custom"],
    tags: ["PLANT-tag"],
    destination_tickets: [{ id: "PLANT-ticket" }],
    public_exposure: "PLANT-exposure",
    occurrences: [{ matches: [{ name: "PLANT-11" }] }],
    detector: {
      name: "generic_high_entropy_secret",
      display_name: "Generic High Entropy Secret",
      nature: "specific",
      family: "generic",
      revocation_credentials: { token: "PLANT-9" },
    },
    ...over,
  };
}

// Every field of GitGuardian's occurrence object (vcsOccurrence), planted where it is not kept.
export const OCC_RAW: Record<string, unknown> = {
  id: "PLANT-occ-id",
  incident_id: "PLANT-occ-incident-id",
  kind: "PLANT-kind",
  source: {
    id: "PLANT-source-id",
    type: "github",
    full_name: "acme/pay",
    url: "https://github.com/acme/pay",
    provider_metadata: { token: "PLANT-PROVIDER" },
  },
  author_name: "PLANT-AUTHOR",
  author_info: { name: "PLANT-AUTHOR-INFO" },
  date: "2026-11-30T09:00:00Z",
  url: "https://github.com/acme/pay/blob/abc123/src/config.ts",
  matches: [{ name: "PLANT-OCC-MATCH" }],
  tags: ["PLANT-occ-tag"],
  incident_name: "PLANT-occ-incident-name",
  sha: "abc123",
  presence: "PLANT-PRESENCE",
  filepath: "src/config.ts",
  change_type: "PLANT-change-type",
};

export const BASE_INCIDENT_FIELDS = [
  "id",
  "date",
  "detector",
  "secret_id",
  "secret_hash",
  "hmsl_hash",
  "gitguardian_url",
  "regression",
  "status",
  "assignee_id",
  "assignee_email",
  "occurrences_count",
  "secret_presence",
  "ignore_reason",
  "triggered_at",
  "ignored_at",
  "ignorer_id",
  "ignorer_api_token_id",
  "resolver_id",
  "resolver_api_token_id",
  "secret_revoked",
  "severity",
  "validity",
  "resolved_at",
  "share_url",
  "tags",
  "custom_tags",
  "feedback_list",
  "incident_name",
  "risk_score",
  "severity_rule_id",
  "due_at",
  "is_vaulted",
  "public_exposure",
  "destination_tickets",
  "occurrences",
];
export const OCCURRENCE_FIELDS = [
  "id",
  "incident_id",
  "kind",
  "source",
  "author_name",
  "author_info",
  "date",
  "url",
  "matches",
  "tags",
  "incident_name",
  "sha",
  "presence",
  "filepath",
  "change_type",
];

export const OCC: GitguardianOccurrenceFields = {
  source_type: "github",
  source_full_name: "acme/pay",
  source_url: "https://github.com/acme/pay",
  file_path: "src/config.ts",
  commit_sha: "abc123",
  occurrence_url: "https://github.com/acme/pay/blob/abc123/src/config.ts",
  occurrence_date: "2026-11-30T09:00:00Z",
};

export function ctx(over: Partial<Parameters<typeof mapGitguardianIncidentToItem>[1]> = {}) {
  return {
    syncedAt: SYNCED,
    apiBase: US,
    occurrence: OCC,
    occurrenceSyncedCount: 3,
    ...over,
  };
}

export function map(raw: unknown, c = ctx()) {
  return mapGitguardianIncidentToItem(raw, c);
}
