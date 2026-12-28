import { expect, test } from "bun:test";
import { describeWithFetchRestore } from "./connector-sync-test-helpers.ts";
import {
  isoHoursAgo,
  readIncidentMetadata,
  runOneSync,
  runOneSyncWithResult,
} from "./testing/pagerduty-sync.test-helpers.ts";

describeWithFetchRestore("pagerduty-sync", () => {
  test("enriches with opened_at_ms, pagerduty_service_id, severity on happy path", async () => {
    const db = await runOneSync([
      {
        id: "PT4KHLK",
        title: "High error rate on payment-service",
        created_at: "2026-05-10T18:30:21Z",
        updated_at: "2026-05-10T18:45:00Z",
        status: "triggered",
        html_url: "https://acme.pagerduty.com/incidents/PT4KHLK",
        priority: { id: "P53ZZH5", type: "priority_reference", name: "P1" },
        service: { id: "PJK1HJ8", type: "service_reference", summary: "payment-service" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT4KHLK");
    expect(meta.opened_at_ms).toBe(Date.parse("2026-05-10T18:30:21Z"));
    expect(meta.pagerduty_service_id).toBe("PJK1HJ8");
    expect(meta.severity).toBe("P1");
    expect(meta.status).toBe("triggered");
    expect(meta.incidentId).toBe("PT4KHLK");
  });

  test("writes urgency when present", async () => {
    const db = await runOneSync([
      {
        id: "PT_URGENT",
        title: "Urgent but no priority",
        created_at: "2026-05-10T18:30:21Z",
        updated_at: "2026-05-10T18:30:21Z",
        status: "triggered",
        urgency: "high",
        service: { id: "PJK1HJ8" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT_URGENT");
    expect(meta.urgency).toBe("high");
  });

  test("omits urgency when absent or empty", async () => {
    const db = await runOneSync([
      {
        id: "PT_NO_URG",
        title: "No urgency field",
        created_at: "2026-05-10T18:30:21Z",
        updated_at: "2026-05-10T18:30:21Z",
        status: "triggered",
        service: { id: "PJK1HJ8" },
      },
      {
        id: "PT_EMPTY_URG",
        title: "Empty urgency string",
        created_at: "2026-05-10T18:30:21Z",
        updated_at: "2026-05-10T18:30:21Z",
        status: "triggered",
        urgency: "",
        service: { id: "PJK1HJ8" },
      },
    ]);
    expect(readIncidentMetadata(db, "PT_NO_URG").urgency).toBeUndefined();
    expect(readIncidentMetadata(db, "PT_EMPTY_URG").urgency).toBeUndefined();
  });

  test("omits severity when priority is null", async () => {
    const db = await runOneSync([
      {
        id: "PT_NULL_PRI",
        title: "Unprioritised incident",
        created_at: "2026-05-10T18:30:21Z",
        updated_at: "2026-05-10T18:30:21Z",
        status: "triggered",
        priority: null,
        service: { id: "PJK1HJ8" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT_NULL_PRI");
    expect(meta.severity).toBeUndefined();
    expect(meta.opened_at_ms).toBe(Date.parse("2026-05-10T18:30:21Z"));
    expect(meta.pagerduty_service_id).toBe("PJK1HJ8");
  });

  test("omits severity when priority.name missing", async () => {
    const db = await runOneSync([
      {
        id: "PT_NO_NAME",
        title: "Priority object without name",
        created_at: "2026-05-10T18:30:21Z",
        updated_at: "2026-05-10T18:30:21Z",
        status: "triggered",
        priority: { id: "P53ZZH5" },
        service: { id: "PJK1HJ8" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT_NO_NAME");
    expect(meta.severity).toBeUndefined();
  });

  test("omits pagerduty_service_id when service object missing", async () => {
    const db = await runOneSync([
      {
        id: "PT_NO_SVC",
        title: "Defensive: no service",
        created_at: "2026-05-10T18:30:21Z",
        updated_at: "2026-05-10T18:30:21Z",
        status: "triggered",
        priority: { name: "P1" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT_NO_SVC");
    expect(meta.pagerduty_service_id).toBeUndefined();
    expect(meta.opened_at_ms).toBe(Date.parse("2026-05-10T18:30:21Z"));
    expect(meta.severity).toBe("P1");
  });

  test("omits pagerduty_service_id when service.id missing", async () => {
    const db = await runOneSync([
      {
        id: "PT_NO_SVC_ID",
        title: "Service summary only",
        created_at: "2026-05-10T18:30:21Z",
        updated_at: "2026-05-10T18:30:21Z",
        status: "triggered",
        priority: { name: "P1" },
        service: { summary: "payment-service" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT_NO_SVC_ID");
    expect(meta.pagerduty_service_id).toBeUndefined();
  });

  test("passes severity through verbatim for non-P1 names", async () => {
    const db = await runOneSync([
      {
        id: "PT_P2",
        title: "P2 verbatim",
        created_at: "2026-05-10T18:30:21Z",
        updated_at: "2026-05-10T18:30:21Z",
        status: "acknowledged",
        priority: { id: "PXX", name: "P2" },
        service: { id: "PJK1HJ8" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT_P2");
    expect(meta.severity).toBe("P2");
  });

  test("omits opened_at_ms when created_at is malformed", async () => {
    const db = await runOneSync([
      {
        id: "PT_BAD_TIME",
        title: "Garbled timestamp",
        created_at: "yesterday",
        updated_at: "2026-05-10T18:30:21Z",
        status: "triggered",
        priority: { name: "P1" },
        service: { id: "PJK1HJ8" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT_BAD_TIME");
    expect(meta.opened_at_ms).toBeUndefined();
    expect(meta.severity).toBe("P1");
    expect(meta.pagerduty_service_id).toBe("PJK1HJ8");
  });

  test("omits opened_at_ms when created_at absent", async () => {
    const db = await runOneSync([
      {
        id: "PT_NO_CREATED",
        title: "No created_at",
        updated_at: "2026-05-10T18:30:21Z",
        status: "triggered",
        priority: { name: "P1" },
        service: { id: "PJK1HJ8" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT_NO_CREATED");
    expect(meta.opened_at_ms).toBeUndefined();
  });

  test("cursor advancement still works with new metadata", async () => {
    const updatedA = isoHoursAgo(26);
    const updatedB = isoHoursAgo(24);
    const { result } = await runOneSyncWithResult([
      {
        id: "PT_A",
        title: "First",
        created_at: isoHoursAgo(27),
        updated_at: updatedA,
        status: "triggered",
        priority: { name: "P1" },
        service: { id: "PJK1HJ8" },
      },
      {
        id: "PT_B",
        title: "Second (newer)",
        created_at: isoHoursAgo(25),
        updated_at: updatedB,
        status: "acknowledged",
        priority: { name: "P2" },
        service: { id: "PJK1HJ8" },
      },
    ]);
    expect(result.itemsUpserted).toBe(2);
    expect(result.cursor).not.toBeNull();
    const cursor = result.cursor as string;
    expect(cursor.startsWith("nimbus-pd2:")).toBe(true);
    const decodedJson = Buffer.from(cursor.slice("nimbus-pd2:".length), "base64url").toString(
      "utf8",
    );
    expect(JSON.parse(decodedJson)).toMatchObject({ lastUpdated: updatedB });
  });

  test("does not throw on entirely malformed row", async () => {
    const db = await runOneSync([{ id: "PT_BARE" }]);
    const meta = readIncidentMetadata(db, "PT_BARE");
    expect(meta.incidentId).toBe("PT_BARE");
    expect(meta.opened_at_ms).toBeUndefined();
    expect(meta.pagerduty_service_id).toBeUndefined();
    expect(meta.severity).toBeUndefined();
  });

  // ── upsertPagerdutyIncident edge branches ────────────────────────────────

  test("falls back to 'Incident <id>' when title field is absent", async () => {
    const db = await runOneSync([
      {
        id: "PT_NO_TITLE",
        status: "triggered",
        created_at: isoHoursAgo(12),
        updated_at: isoHoursAgo(12),
      },
    ]);
    const row = db
      .prepare("SELECT title FROM item WHERE service = ? AND external_id = ?")
      .get("pagerduty", "PT_NO_TITLE") as { title: string };
    expect(row.title).toBe("Incident PT_NO_TITLE");
  });

  test("truncates title longer than 512 characters", async () => {
    const longTitle = "A".repeat(600);
    const db = await runOneSync([
      {
        id: "PT_LONG_TITLE",
        title: longTitle,
        status: "triggered",
        created_at: isoHoursAgo(12),
        updated_at: isoHoursAgo(12),
      },
    ]);
    const row = db
      .prepare("SELECT title FROM item WHERE service = ? AND external_id = ?")
      .get("pagerduty", "PT_LONG_TITLE") as { title: string };
    expect(row.title).toHaveLength(512);
    expect(row.title).toBe("A".repeat(512));
  });

  test("url is null when html_url is absent", async () => {
    const db = await runOneSync([
      {
        id: "PT_NO_URL",
        title: "No url",
        status: "triggered",
        created_at: isoHoursAgo(12),
        updated_at: isoHoursAgo(12),
      },
    ]);
    const row = db
      .prepare("SELECT url FROM item WHERE service = ? AND external_id = ?")
      .get("pagerduty", "PT_NO_URL") as { url: string | null };
    expect(row.url).toBeNull();
  });

  test("modifiedAt falls back to now when updated_at is malformed", async () => {
    const before = Date.now();
    const db = await runOneSync([
      {
        id: "PT_BAD_UPDATED",
        title: "Garbled updated_at",
        status: "triggered",
        created_at: isoHoursAgo(12),
        updated_at: "not-a-date",
      },
    ]);
    const after = Date.now();
    const row = db
      .prepare("SELECT modified_at FROM item WHERE service = ? AND external_id = ?")
      .get("pagerduty", "PT_BAD_UPDATED") as { modified_at: number };
    expect(row.modified_at).toBeGreaterThanOrEqual(before);
    expect(row.modified_at).toBeLessThanOrEqual(after);
  });

  test("omits pagerduty_service_id when service.id is empty string", async () => {
    const db = await runOneSync([
      {
        id: "PT_EMPTY_SVC_ID",
        title: "Empty service id",
        status: "triggered",
        created_at: isoHoursAgo(12),
        updated_at: isoHoursAgo(12),
        service: { id: "" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT_EMPTY_SVC_ID");
    expect(meta.pagerduty_service_id).toBeUndefined();
  });

  test("omits severity when priority.name is empty string", async () => {
    const db = await runOneSync([
      {
        id: "PT_EMPTY_PRI_NAME",
        title: "Empty priority name",
        status: "triggered",
        created_at: isoHoursAgo(12),
        updated_at: isoHoursAgo(12),
        priority: { id: "P1", name: "" },
      },
    ]);
    const meta = readIncidentMetadata(db, "PT_EMPTY_PRI_NAME");
    expect(meta.severity).toBeUndefined();
  });
});
