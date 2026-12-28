import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  getGuardContext,
  reloadGuardOwnDomains,
  rememberGuardOwnInputs,
  setGuardContext,
} from "./guard-context.ts";

// The context is module state shared by every test in a worker, so each test here sets the state it
// needs rather than relying on what an earlier file left behind.

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  setGuardContext(undefined);
  rememberGuardOwnInputs([], null);
});

afterEach(() => {
  setGuardContext(undefined);
  rememberGuardOwnInputs([], null);
  db.close();
});

test("before boot has set a context, a reload does nothing", () => {
  reloadGuardOwnDomains(db);
  expect(getGuardContext()).toBeUndefined();
});

test("a reload keeps the salt and re-reads the remembered own addresses", () => {
  const salt = new Uint8Array(32).fill(7);
  setGuardContext({ salt, own: { domains: new Set(), addresses: new Set() } });
  rememberGuardOwnInputs(["acme.example"], null);
  reloadGuardOwnDomains(db);
  const ctx = getGuardContext();
  expect(ctx?.salt).toBe(salt);
  expect(ctx?.own.domains.has("acme.example")).toBe(true);
});
