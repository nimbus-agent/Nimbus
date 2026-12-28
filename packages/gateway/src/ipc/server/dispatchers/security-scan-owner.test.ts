/**
 * The secret scan is the owner's: only `cli`, `ui` and `editor` connections may start or cancel
 * one, its notifications reach only the connection that started it, and only that connection may
 * cancel it. A scan's results carry each finding's context snippet; sent to every connection, an
 * outside agent (`mcp`) would receive a map of where the owner's secrets sit.
 */
import { describe, expect, test } from "bun:test";
import type { ClientKind } from "../client-kind.ts";
import { RpcMethodError } from "../rpc-error.ts";
import {
  cancelSecurityScansOf,
  requireSecurityScanCaller,
  SecurityScanOwners,
} from "./security-scan-owner.ts";

const ALL_KINDS: ClientKind[] = [
  "cli",
  "ui",
  "editor",
  "mcp",
  "unknown",
  "http",
  "chatops",
  "fleet",
  "push",
];

describe("requireSecurityScanCaller", () => {
  test("serves cli, ui and editor", () => {
    for (const kind of ["cli", "ui", "editor"] as const) {
      expect(() => requireSecurityScanCaller("security.scan", kind)).not.toThrow();
      expect(() => requireSecurityScanCaller("security.scanCancel", kind)).not.toThrow();
    }
  });

  test("refuses every other kind with -32000 ERR_SECURITY_FORBIDDEN_CLIENT", () => {
    for (const kind of ALL_KINDS.filter((k) => !["cli", "ui", "editor"].includes(k))) {
      let err: unknown;
      try {
        requireSecurityScanCaller("security.scan", kind);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(RpcMethodError);
      expect((err as RpcMethodError).rpcCode).toBe(-32000);
      expect((err as RpcMethodError).message).toMatch(/^ERR_SECURITY_FORBIDDEN_CLIENT: /);
    }
  });
});

describe("SecurityScanOwners", () => {
  test("a scan's notifications go to its starter only", () => {
    const sent: Array<[string, string]> = [];
    const owners = new SecurityScanOwners();
    const notify = owners.notifierFor("c1", (id, m) => {
      sent.push([id, m]);
      return true;
    });
    notify("security.scanProgress", { jobId: "j1", scanned: 1, total: 2 });
    expect(sent).toEqual([["c1", "security.scanProgress"]]);
  });

  test("only the starter may cancel, while the scan runs", () => {
    const owners = new SecurityScanOwners();
    const notify = owners.notifierFor("c1", () => true);
    owners.record("j1", "c1");
    expect(owners.mayCancel("j1", "c2")).toBe(false);
    expect(owners.mayCancel("j1", "c1")).toBe(true);
    notify("security.scanDone", { jobId: "j1" });
    expect(owners.mayCancel("j1", "c1")).toBe(false);
    expect(owners.size).toBe(0);
  });

  test("an error also ends ownership", () => {
    const owners = new SecurityScanOwners();
    const notify = owners.notifierFor("c1", () => true);
    owners.record("j1", "c1");
    notify("security.scanError", { jobId: "j1", code: -32603, message: "x" });
    expect(owners.size).toBe(0);
  });

  test("a scan that finished before its job id was recorded leaves nothing behind", () => {
    const owners = new SecurityScanOwners();
    const notify = owners.notifierFor("c1", () => true);
    notify("security.scanDone", { jobId: "j1" });
    owners.record("j1", "c1");
    expect(owners.mayCancel("j1", "c1")).toBe(false);
    expect(owners.size).toBe(0);
  });

  test("an unknown job cannot be cancelled by anyone", () => {
    expect(new SecurityScanOwners().mayCancel("nope", "c1")).toBe(false);
  });

  test("jobsOf lists a connection's running scans, and the hook cancels exactly those", () => {
    const owners = new SecurityScanOwners();
    owners.record("j1", "c1");
    owners.record("j2", "c2");
    owners.record("j3", "c1");
    expect(owners.jobsOf("c1").sort()).toEqual(["j1", "j3"]);
    const cancelled: string[] = [];
    const n = cancelSecurityScansOf("c1", owners, (id) => {
      cancelled.push(id);
      return true;
    });
    expect([n, cancelled.sort()]).toEqual([2, ["j1", "j3"]]);
    expect(cancelSecurityScansOf("c9", owners, () => true)).toBe(0);
  });
});
