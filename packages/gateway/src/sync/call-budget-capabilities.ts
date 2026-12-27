/** A syncable's view of its OWN service's call budget (`index/connector-call-budget-store.ts`). */

import type { Database } from "bun:sqlite";
import {
  type AccountUsage,
  type CallBudgetState,
  countCall,
  markSmallAccount,
  readCallBudget,
  recordAccountUsage,
} from "../index/connector-call-budget-store.ts";

export type { AccountUsage, CallBudgetState } from "../index/connector-call-budget-store.ts";

export type CallBudget = {
  read(day: string): CallBudgetState;
  /** Counts one call, before it is made: a call that fails was still asked of the service. */
  count(day: string): void;
  recordUsage(day: string, usage: AccountUsage): void;
  markSmallAccount(day: string): void;
};

export function callBudgetFor(db: Database, service: string): CallBudget {
  return {
    read: (day) => readCallBudget(db, service, day),
    count: (day) => {
      countCall(db, service, day);
    },
    recordUsage: (day, usage) => {
      recordAccountUsage(db, service, day, usage);
    },
    markSmallAccount: (day) => {
      markSmallAccount(db, service, day);
    },
  };
}
