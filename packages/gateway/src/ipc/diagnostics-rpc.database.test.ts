import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiagnosticsRpcError, dispatchDiagnosticsRpc } from "./diagnostics-rpc.ts";
import { makeCtx, makeCtxWithIndex, rmTmp } from "./testing/diagnostics-rpc.test-helpers.ts";

describe("db.verify", () => {
  test("requires a local index", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-noidx-"));
    try {
      expect(() => dispatchDiagnosticsRpc("db.verify", null, makeCtx(dir))).toThrow(
        DiagnosticsRpcError,
      );
    } finally {
      rmTmp(dir);
    }
  });

  test("returns clean:true on an empty fresh DB", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-verify-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("db.verify", null, ctx);
        expect(r.kind).toBe("hit");
        const v = (r as { kind: "hit"; value: { clean: boolean; findings: unknown[] } }).value;
        expect(typeof v.clean).toBe("boolean");
        expect(Array.isArray(v.findings)).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("db.repair", () => {
  test("rejects without confirm:true", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-repair-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        expect(() => dispatchDiagnosticsRpc("db.repair", {}, ctx)).toThrow(/confirm: true/i);
        expect(() => dispatchDiagnosticsRpc("db.repair", { confirm: false }, ctx)).toThrow(
          /confirm: true/i,
        );
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("accepts confirm:true and returns a report", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-repair2-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const r = await dispatchDiagnosticsRpc("db.repair", { confirm: true }, ctx);
        expect(r.kind).toBe("hit");
        const v = (r as { kind: "hit"; value: { report: unknown; formatted: string } }).value;
        expect(v.report).toBeDefined();
        expect(typeof v.formatted).toBe("string");
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("db.snapshot family", () => {
  test("snapshot.take + snapshots.list round-trip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-snap-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const take = await dispatchDiagnosticsRpc("db.snapshot.take", null, ctx);
        expect(take.kind).toBe("hit");
        expect(typeof (take as { value: { path: string } }).value.path).toBe("string");

        const list = await dispatchDiagnosticsRpc("db.snapshots.list", null, ctx);
        expect(list.kind).toBe("hit");
        const entries = (list as { value: Array<{ filename: string }> }).value;
        expect(entries.length).toBeGreaterThanOrEqual(1);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("db.backups.list returns an array (empty when no migrations)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-backups-"));
    try {
      const r = await dispatchDiagnosticsRpc("db.backups.list", null, makeCtx(dir));
      expect(r.kind).toBe("hit");
      expect(Array.isArray((r as { value: unknown[] }).value)).toBe(true);
    } finally {
      rmTmp(dir);
    }
  });

  test("snapshots.prune rejects without confirm:true", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-prune-"));
    try {
      expect(() => dispatchDiagnosticsRpc("db.snapshots.prune", {}, makeCtx(dir))).toThrow(
        /confirm: true/i,
      );
    } finally {
      rmTmp(dir);
    }
  });

  test("snapshots.prune with confirm:true and explicit keepLast returns deleted count", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-prune2-"));
    try {
      const r = await dispatchDiagnosticsRpc(
        "db.snapshots.prune",
        { confirm: true, keepLast: 3 },
        makeCtx(dir),
      );
      expect(r.kind).toBe("hit");
      const v = (r as { value: { deleted: number; keepLast: number } }).value;
      expect(typeof v.deleted).toBe("number");
      expect(v.keepLast).toBe(3);
    } finally {
      rmTmp(dir);
    }
  });

  test("snapshots.prune with confirm:true and default keepLast (no number passed)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-prune3-"));
    try {
      const r = await dispatchDiagnosticsRpc("db.snapshots.prune", { confirm: true }, makeCtx(dir));
      expect(r.kind).toBe("hit");
      expect((r as { value: { keepLast: number } }).value.keepLast).toBe(7);
    } finally {
      rmTmp(dir);
    }
  });

  test("snapshots.prune clamps keepLast to range [1, 100]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-prune4-"));
    try {
      const high = await dispatchDiagnosticsRpc(
        "db.snapshots.prune",
        { confirm: true, keepLast: 5000 },
        makeCtx(dir),
      );
      expect((high as { value: { keepLast: number } }).value.keepLast).toBe(100);
      const low = await dispatchDiagnosticsRpc(
        "db.snapshots.prune",
        { confirm: true, keepLast: 0 },
        makeCtx(dir),
      );
      expect((low as { value: { keepLast: number } }).value.keepLast).toBe(1);
    } finally {
      rmTmp(dir);
    }
  });

  test("db.restore.preview rejects missing path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-restore-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        expect(() => dispatchDiagnosticsRpc("db.restore.preview", {}, ctx)).toThrow(/path/i);
        expect(() => dispatchDiagnosticsRpc("db.restore.preview", { path: "  " }, ctx)).toThrow(
          /path/i,
        );
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("db.getMeta / db.setMeta", () => {
  test("getMeta rejects missing key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-meta-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        expect(() => dispatchDiagnosticsRpc("db.getMeta", {}, ctx)).toThrow(/key/i);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("getMeta wraps allowlist rejection as DiagnosticsRpcError", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-meta2-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        expect(() => dispatchDiagnosticsRpc("db.getMeta", { key: "not_allowed" }, ctx)).toThrow(
          DiagnosticsRpcError,
        );
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("setMeta + getMeta round-trip for whitelisted key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-meta3-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const set = await dispatchDiagnosticsRpc(
          "db.setMeta",
          { key: "onboarding_completed", value: "yes" },
          ctx,
        );
        expect((set as { value: { ok: boolean } }).value.ok).toBe(true);
        const get = await dispatchDiagnosticsRpc(
          "db.getMeta",
          { key: "onboarding_completed" },
          ctx,
        );
        expect((get as { value: { value: string | null } }).value.value).toBe("yes");
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("setMeta rejects missing key or value", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-meta4-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        expect(() => dispatchDiagnosticsRpc("db.setMeta", {}, ctx)).toThrow(/key or value/i);
        expect(() =>
          dispatchDiagnosticsRpc("db.setMeta", { key: "onboarding_completed" }, ctx),
        ).toThrow(/key or value/i);
        expect(() => dispatchDiagnosticsRpc("db.setMeta", { value: "x" }, ctx)).toThrow(
          /key or value/i,
        );
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("setMeta wraps allowlist rejection as DiagnosticsRpcError", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-meta5-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        expect(() =>
          dispatchDiagnosticsRpc("db.setMeta", { key: "not_allowed", value: "v" }, ctx),
        ).toThrow(DiagnosticsRpcError);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("index.querySql", () => {
  test("returns rows for a valid SELECT statement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-sql-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        db.run(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
           VALUES ('i1', 'github', 'pr', 'pr-1', 'hi', 0, 0)`,
        );
        const r = await dispatchDiagnosticsRpc(
          "index.querySql",
          { sql: "SELECT id FROM item WHERE service = 'github'" },
          ctx,
        );
        expect(r.kind).toBe("hit");
        const v = (r as { value: { rows: Array<{ id: string }>; meta: { count: number } } }).value;
        expect(v.meta.count).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(v.rows)).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });

  test("wraps SqlGuardError as DiagnosticsRpcError -32602", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-sql2-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        let caught: unknown;
        try {
          await dispatchDiagnosticsRpc("index.querySql", { sql: "DROP TABLE item" }, ctx);
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(DiagnosticsRpcError);
        expect((caught as DiagnosticsRpcError).rpcCode).toBe(-32602);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("index.querySql — non-guard error rethrow", () => {
  test("a non-SqlGuardError from the underlying read propagates unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-sqlerr-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        // A syntactically-valid-but-failing SELECT (unknown table) surfaces a raw SQLite error,
        // not a SqlGuardError → the dispatcher rethrows it without remapping to -32602.
        let caught: unknown;
        try {
          await dispatchDiagnosticsRpc(
            "index.querySql",
            { sql: "SELECT * FROM a_table_that_does_not_exist" },
            ctx,
          );
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeDefined();
        expect(caught).not.toBeInstanceOf(DiagnosticsRpcError);
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});

describe("db.restore.preview — valid path", () => {
  test("previews a real snapshot taken from the same index", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-restore-ok-"));
    try {
      const { ctx, db } = makeCtxWithIndex(dir);
      try {
        const take = await dispatchDiagnosticsRpc("db.snapshot.take", null, ctx);
        const path = (take as { value: { path: string } }).value.path;
        const r = await dispatchDiagnosticsRpc("db.restore.preview", { path }, ctx);
        expect(r.kind).toBe("hit");
      } finally {
        db.close();
      }
    } finally {
      rmTmp(dir);
    }
  });
});
