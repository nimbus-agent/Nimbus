/** Above this size, or below this much free disk space, `nimbus status` says what helps. */
const LARGE_BYTES = 2 * 1024 ** 3;
const LOW_DISK_BYTES = 2 * 1024 ** 3;
/** Less empty space than this is not worth a stopped Gateway. */
const WORTH_COMPACTING_BYTES = 100 * 1024 ** 2;

const isBytes = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function size(bytes: number): string {
  return bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : `${(bytes / 1024 ** 2).toFixed(0)} MB`;
}

/** What the index takes on the disk. Nothing when the gateway is older and does not say. */
export function storageLines(index: unknown): string[] {
  const { indexSizeBytes: total, storage } = recordOf(index);
  const { emptyBytes: empty, diskFreeBytes: diskFree, putAside } = recordOf(storage);
  if (!isBytes(total) || !isBytes(empty)) return [];

  const worthIt = empty >= WORTH_COMPACTING_BYTES;
  const emptyPart = worthIt ? `, ${size(empty)} of it empty` : "";
  const lines = [`Database: ${size(total)}${emptyPart}`];
  const low = isBytes(diskFree) && diskFree < LOW_DISK_BYTES;
  if (low) lines.push(`  Only ${size(diskFree)} is free on its disk.`);
  if (worthIt && (low || total > LARGE_BYTES)) {
    lines.push(`  To give ${size(empty)} back to the disk: nimbus stop, then nimbus db compact`);
  }
  const { count, bytes } = recordOf(putAside);
  if (isBytes(count) && count > 0 && isBytes(bytes)) {
    const what = count === 1 ? "1 old database" : `${String(count)} old databases`;
    lines.push(
      `  ${what} from before a restore: ${size(bytes)} in the backups folder. Nimbus does not delete them.`,
    );
  }
  return lines;
}
