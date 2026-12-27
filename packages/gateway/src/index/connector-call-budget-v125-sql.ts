/**
 * V125 - monday.com: the day's API call count of a connector whose limit is per account and per day,
 * and the monday.com user id of a person.
 *
 * The budget is a table of its own, not part of the sync cursor: `sync --full` and `index rebody`
 * clear the cursor, and would start a new budget.
 */
export const CALL_BUDGET_V125_DESCRIPTION = "connector call budget and monday.com person ids";

export const CALL_BUDGET_V125_SQL = `CREATE TABLE IF NOT EXISTS connector_call_budget (
  service       TEXT PRIMARY KEY,
  day           TEXT NOT NULL,
  calls         INTEGER NOT NULL DEFAULT 0,
  total         INTEGER,
  consumption   INTEGER,
  calls_at_read INTEGER,
  read_at       INTEGER,
  small_account INTEGER NOT NULL DEFAULT 0
)`;

export const PERSON_MONDAY_ID_V125_ALTER_SQL = "ALTER TABLE person ADD COLUMN monday_user_id TEXT";
