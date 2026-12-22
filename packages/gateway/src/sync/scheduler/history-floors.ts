/**
 * One-shot cold-start floors (epoch ms) per service, set by an owner-initiated
 * `index.rebody --since`. In-memory ONLY: a restart drops a pending backfill
 * back to the connector's own 30-day floor, which is the safe direction —
 * the user can ask again, and nothing silently keeps re-walking history.
 */

/**
 * Each value is a fresh token object, so a run can tell the floor it read from one armed while it
 * was running (compared by identity in `consume`, never by value).
 */
export type HistoryFloor = { readonly floorMs: number };

export class HistoryFloors {
  private readonly floors = new Map<string, HistoryFloor>();

  set(serviceId: string, floorMs: number): void {
    this.floors.set(serviceId, { floorMs });
  }

  read(serviceId: string): HistoryFloor | undefined {
    return this.floors.get(serviceId);
  }

  /** Drops `serviceId`'s floor only if it is still `read`, the one the finishing run started with. */
  consume(serviceId: string, read: HistoryFloor | undefined): void {
    if (read !== undefined && this.floors.get(serviceId) === read) {
      this.floors.delete(serviceId);
    }
  }
}
