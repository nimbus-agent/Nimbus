// The cursor of a local folder walk: the newest modification time it has indexed.

export type ModifiedTipCursor = { tip: number };

/** No cursor, or one that cannot be read, walks from the beginning. */
export function decodeTipCursor(cursor: string | null): ModifiedTipCursor {
  if (cursor === null) {
    return { tip: 0 };
  }
  try {
    const parsed = JSON.parse(cursor) as { tip?: number };
    return { tip: typeof parsed.tip === "number" ? parsed.tip : 0 };
  } catch {
    return { tip: 0 };
  }
}

export function encodeTipCursor(state: ModifiedTipCursor): string {
  return JSON.stringify(state);
}
