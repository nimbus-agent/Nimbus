import { describe, expect, test } from "bun:test";

import {
  createUndeclaredAuditReads,
  UNDECLARED_AUDIT_READ_WARNING,
} from "./undeclared-audit-reads.ts";

function recorder(): {
  warned: Array<[string, string]>;
  reads: ReturnType<typeof createUndeclaredAuditReads>;
} {
  const warned: Array<[string, string]> = [];
  return { warned, reads: createUndeclaredAuditReads((m, line) => warned.push([m, line])) };
}

describe("I63 step 1: the undeclared audit-read tracker", () => {
  test("note warns once per (clientId, method)", () => {
    const { warned, reads } = recorder();
    reads.note("c1", "audit.list");
    reads.note("c1", "audit.list");
    reads.note("c1", "audit.toolCalls");
    reads.note("c2", "audit.list");
    reads.note("c2", "audit.toolCalls");
    reads.note("c2", "audit.toolCalls");
    expect(warned.map(([m]) => m)).toEqual([
      "audit.list",
      "audit.toolCalls",
      "audit.list",
      "audit.toolCalls",
    ]);
  });

  test("forget clears a connection's state", () => {
    const { warned, reads } = recorder();
    reads.note("c1", "audit.export");
    reads.note("c2", "audit.export");
    reads.forget("c1");
    reads.forget("never-seen");
    reads.note("c1", "audit.export");
    reads.note("c2", "audit.export");
    expect(warned.map(([m]) => m)).toEqual(["audit.export", "audit.export", "audit.export"]);
  });

  test("the line is exactly UNDECLARED_AUDIT_READ_WARNING(method) and holds no client id", () => {
    const { warned, reads } = recorder();
    const clientId = "3f1c2b9e-0d4a-4e57-9b8f-c0ffee000001";
    reads.note(clientId, "audit.exportAll");
    expect(warned).toEqual([["audit.exportAll", UNDECLARED_AUDIT_READ_WARNING("audit.exportAll")]]);
    expect(warned[0]?.[1]).not.toContain(clientId);
    expect(UNDECLARED_AUDIT_READ_WARNING("audit.exportAll")).toBe(
      "audit.exportAll: read on a connection that declared no kind; undeclared reads of audit.exportAll will be refused in a future release (declare the connection's kind with session.declareKind)",
    );
  });
});
