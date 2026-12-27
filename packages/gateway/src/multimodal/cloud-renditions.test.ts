import { describe, expect, test } from "bun:test";
import { driveByteUrl, onedriveByteUrl } from "./cloud-renditions.ts";

describe("the credential rule", () => {
  test("a Drive URL is CONSTRUCTED by us, so it carries the bearer", () => {
    const u = driveByteUrl("1AbC");
    expect(u.kind).toBe("constructed");
    expect(u.bearer).toBe(true);
    expect(u.url).toBe(
      "https://www.googleapis.com/drive/v3/files/1AbC?alt=media&supportsAllDrives=true",
    );
  });

  test("a OneDrive download URL is PROVIDER-returned, so it carries NO bearer", () => {
    expect(onedriveByteUrl("https://x.sharepoint.com/d?t=1").bearer).toBe(false);
  });

  test("an external id is percent-encoded into the Drive path", () => {
    expect(driveByteUrl("a/b?c").url).toContain("a%2Fb%3Fc");
  });
});
