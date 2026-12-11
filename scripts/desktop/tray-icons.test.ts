import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// `packages/ui/src-tauri/src/tray.rs` `icon_bytes` picks one of these four for the gateway phase
// and the renderer's aggregate health. Until v12.7.0 all four were the same placeholder file, so
// a stopped gateway or a degraded connector never changed the icon (found in the Windows smoke).
const ICONS = join(import.meta.dir, "..", "..", "packages", "ui", "src-tauri", "icons");
const NAMES = ["tray-normal.png", "tray-amber.png", "tray-red.png", "tray-template.png"] as const;

function png(name: string): Buffer {
  return readFileSync(join(ICONS, name));
}

describe("tray icons", () => {
  test("the four tray icons are four different images", () => {
    const hashes = NAMES.map((n) => createHash("sha256").update(png(n)).digest("hex"));
    expect(new Set(hashes).size).toBe(NAMES.length);
  });

  test("each is a 32x32 RGBA PNG", () => {
    for (const name of NAMES) {
      const b = png(name);
      expect(b.subarray(1, 4).toString("latin1")).toBe("PNG");
      expect([b.readUInt32BE(16), b.readUInt32BE(20), b[24], b[25]]).toEqual([32, 32, 8, 6]);
    }
  });
});
