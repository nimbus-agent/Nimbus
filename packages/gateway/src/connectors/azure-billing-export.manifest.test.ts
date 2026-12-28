// Which runs of one billing month the Azure export reader accepts, over a fake Blob Storage client.
import { describe, expect, test } from "bun:test";
import {
  AZURE_EXPORT_MAX_FILES,
  AZURE_MAX_RUNS_TRIED,
  type AzureBlobClient,
  readAzureExportMonth,
} from "./azure-billing-export.ts";

const CSV =
  "BillingAccountId,BilledCost,BillingCurrency,ChargePeriodStart,ServiceName,BillingPeriodStart\n" +
  "111,5,USD,2026-11-02T00:00:00Z,Storage,2026-11-01T00:00:00Z\n";

type Blob = string | "transient" | undefined;

/** Blob name to its text; a missing name is a permanent failure. */
function blobs(files: Record<string, Blob>) {
  const asked: string[] = [];
  const client = {
    download: async (name: string) => {
      asked.push(name);
      const f = files[name];
      if (f === undefined || f === "transient") {
        return { ok: false as const, transient: f === "transient" };
      }
      return { ok: true as const, bytes: new TextEncoder().encode(f) };
    },
  } as unknown as AzureBlobClient;
  return { client, asked };
}

const manifest = (...names: unknown[]) =>
  JSON.stringify({ blobs: names.map((blobName) => ({ blobName })) });

const read = (files: Record<string, Blob>, manifests: string[] = ["m"]) =>
  readAzureExportMonth(
    blobs(files).client,
    "exp",
    manifests.map((m) => ({ manifest: m })),
    "2026-11",
  );
const gap = (reason: string) => ({ kind: "month_gap" as const, reason });

describe("readAzureExportMonth: a manifest that cannot be trusted", () => {
  const noFiles = "the 2026-11 export manifest lists no data files; that month was not updated";

  test("not JSON, or an entry without a blob name, updates nothing", async () => {
    expect(await read({ m: "<Error/>" })).toEqual(gap(noFiles));
    expect(await read({ m: manifest("exp/a.csv", 7), "exp/a.csv": CSV })).toEqual(gap(noFiles));
  });

  test("a manifest that cannot be downloaded is a gap; a transient failure is a retry", async () => {
    expect(await read({})).toEqual(
      gap("the 2026-11 export manifest could not be read; that month was not updated"),
    );
    expect(await read({ m: "transient" })).toEqual({ kind: "retry" });
  });

  test("more files than the cap are refused before any is downloaded", async () => {
    const names = Array.from(
      { length: AZURE_EXPORT_MAX_FILES + 1 },
      (_, i) => `exp/${String(i)}.csv`,
    );
    const f = blobs({ m: manifest(...names) });
    const out = await readAzureExportMonth(f.client, "exp", [{ manifest: "m" }], "2026-11");
    expect(out).toEqual(
      gap(
        `the 2026-11 export has more than ${String(AZURE_EXPORT_MAX_FILES)} files; that month was not updated`,
      ),
    );
    expect(f.asked).toEqual(["m"]);
  });

  test("only the newest runs are tried: a complete run older than the limit is not read", async () => {
    const old = Array.from({ length: AZURE_MAX_RUNS_TRIED }, (_, i) => `broken${String(i)}`);
    const files = { good: manifest("exp/a.csv"), "exp/a.csv": CSV };
    const f = blobs(files);
    const out = await readAzureExportMonth(
      f.client,
      "exp",
      [...old, "good"].map((m) => ({ manifest: m })),
      "2026-11",
    );
    expect(Array.isArray(out)).toBe(false);
    expect(f.asked).toEqual(old);
    expect(Array.isArray(await read(files, [...old.slice(1), "good"]))).toBe(true);
  });

  test("a month with no run to read says so", async () => {
    expect(await read({}, [])).toEqual(
      gap("the 2026-11 export has no run to read; that month was not updated"),
    );
  });
});
