import {
  ACCESS_REVIEW_V123_DESCRIPTION,
  ACCESS_REVIEW_V123_SQL,
} from "../access-review-v123-sql.ts";
import {
  AUDIT_DECISION_V114_DESCRIPTION,
  AUDIT_DECISION_V114_SQL,
} from "../audit-decision-v114-sql.ts";
import {
  CLOUDWATCH_INTERVAL_V128_DESCRIPTION,
  CLOUDWATCH_INTERVAL_V128_SQL,
} from "../cloudwatch-interval-v128-sql.ts";
import {
  DEPS_WATCH_MARKER_V117_DESCRIPTION,
  DEPS_WATCH_MARKER_V117_SQL,
} from "../deps-watch-marker-v117-sql.ts";
import { GUARD_V119_DESCRIPTION, GUARD_V119_SQL } from "../guard-v119-sql.ts";
import { HONEYTOKEN_V121_DESCRIPTION, HONEYTOKEN_V121_SQL } from "../honeytoken-v121-sql.ts";
import {
  IDENTITY_EVENT_V124_DESCRIPTION,
  IDENTITY_EVENT_V124_SQL,
} from "../identity-event-v124-sql.ts";
import {
  INCIDENT_ALERT_DECISION_V127_DESCRIPTION,
  INCIDENT_ALERT_DECISION_V127_SQL,
} from "../incident-alert-decision-v127-sql.ts";
import {
  INCIDENT_CAUSE_V130_DESCRIPTION,
  INCIDENT_CAUSE_V130_SQL,
} from "../incident-cause-v130-sql.ts";
import { ITEM_AUTHOR_V120_DESCRIPTION, ITEM_AUTHOR_V120_SQL } from "../item-author-v120-sql.ts";
import {
  SECURITY_FINDING_V116_DESCRIPTION,
  SECURITY_FINDING_V116_SQL,
} from "../security-finding-v116-sql.ts";
import { SESSION_META_V115_DESCRIPTION, SESSION_META_V115_SQL } from "../session-meta-v115-sql.ts";
import { SUPPLY_CHAIN_V122_DESCRIPTION, SUPPLY_CHAIN_V122_SQL } from "../supply-chain-v122-sql.ts";
import { migrateIndexedV125ToV126 } from "./arrival-step.ts";
import {
  migrateIndexedV117ToV118,
  migrateIndexedV124ToV125,
  migrateIndexedV128ToV129,
} from "./column-steps.ts";
import { type IndexedSchemaStep, simpleStep } from "./step-helpers.ts";

/** The declarative steps from V113 on. New steps are appended here. */
export const STEPS_V114_PLUS: readonly IndexedSchemaStep[] = [
  simpleStep(113, 114, AUDIT_DECISION_V114_DESCRIPTION, AUDIT_DECISION_V114_SQL),
  simpleStep(114, 115, SESSION_META_V115_DESCRIPTION, SESSION_META_V115_SQL),
  simpleStep(115, 116, SECURITY_FINDING_V116_DESCRIPTION, SECURITY_FINDING_V116_SQL),
  simpleStep(116, 117, DEPS_WATCH_MARKER_V117_DESCRIPTION, DEPS_WATCH_MARKER_V117_SQL),
  // An added column: a probed step, not `simpleStep`, because SQLite has no ADD COLUMN IF NOT EXISTS.
  { fromVersion: 117, toVersion: 118, apply: migrateIndexedV117ToV118 },
  simpleStep(118, 119, GUARD_V119_DESCRIPTION, GUARD_V119_SQL),
  simpleStep(119, 120, ITEM_AUTHOR_V120_DESCRIPTION, ITEM_AUTHOR_V120_SQL),
  simpleStep(120, 121, HONEYTOKEN_V121_DESCRIPTION, HONEYTOKEN_V121_SQL),
  simpleStep(121, 122, SUPPLY_CHAIN_V122_DESCRIPTION, SUPPLY_CHAIN_V122_SQL),
  simpleStep(122, 123, ACCESS_REVIEW_V123_DESCRIPTION, ACCESS_REVIEW_V123_SQL),
  simpleStep(123, 124, IDENTITY_EVENT_V124_DESCRIPTION, IDENTITY_EVENT_V124_SQL),
  // An added column too, so probed like V118.
  { fromVersion: 124, toVersion: 125, apply: migrateIndexedV124ToV125 },
  // Reads and rewrites data: the cursors of four readers become places in the new order.
  { fromVersion: 125, toVersion: 126, apply: migrateIndexedV125ToV126 },
  simpleStep(126, 127, INCIDENT_ALERT_DECISION_V127_DESCRIPTION, INCIDENT_ALERT_DECISION_V127_SQL),
  simpleStep(127, 128, CLOUDWATCH_INTERVAL_V128_DESCRIPTION, CLOUDWATCH_INTERVAL_V128_SQL),
  // An added column, probed.
  { fromVersion: 128, toVersion: 129, apply: migrateIndexedV128ToV129 },
  simpleStep(129, 130, INCIDENT_CAUSE_V130_DESCRIPTION, INCIDENT_CAUSE_V130_SQL),
];
