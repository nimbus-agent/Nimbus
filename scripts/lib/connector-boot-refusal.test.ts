import { describe, expect, test } from "bun:test";

import { isCredentialRefusal } from "./connector-boot-refusal.ts";

describe("isCredentialRefusal", () => {
  test("one missing variable, as requireProcessEnv reports it", () => {
    expect(isCredentialRefusal("error: GITHUB_PAT is not set\n")).toBe(true);
  });

  test("every missing variable in one line, as connectors 0.37.2 report it", () => {
    // The three lines the compiled 0.37.2 binary printed when the gate first met them.
    for (const line of [
      "nimbus-gateway: APPLE_ICLOUD_EMAIL and APPLE_ICLOUD_APP_PASSWORD are not set",
      "nimbus-gateway: IMAP_HOST, IMAP_USERNAME, IMAP_PASSWORD, IMAP_SMTP_HOST, IMAP_SMTP_USERNAME and IMAP_SMTP_PASSWORD are not set",
      "nimbus-gateway: PROTONMAIL_USERNAME, PROTONMAIL_PASSWORD, PROTONMAIL_SMTP_USERNAME and PROTONMAIL_SMTP_PASSWORD are not set",
    ]) {
      expect(isCredentialRefusal(`${line}\n`)).toBe(true);
    }
  });

  test("a crash is not a refusal, whatever it says about being set", () => {
    for (const stderr of [
      "",
      "TypeError: undefined is not a function",
      "error: Cannot find module './server.ts'",
      "the credentials are not set",
      "its options are not set up",
      "value is not set",
    ]) {
      expect(isCredentialRefusal(stderr)).toBe(false);
    }
  });
});
