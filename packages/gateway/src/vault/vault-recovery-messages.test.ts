import { expect, test } from "bun:test";

import {
  connectorUnreadableDetail,
  REGENERATE_GROUP_LABEL,
  regeneratedNotice,
  unreadableBootNotice,
  unreadableItemMessage,
} from "./vault-recovery-messages.ts";

test("M1 is exact", () => {
  expect(unreadableItemMessage("k")).toBe(
    'Vault read failed: the macOS keychain item "k" was saved by a different Nimbus build, and this build is not allowed to read it. Store it again to replace it (nimbus vault set k, or the sign-in command nimbus doctor names).',
  );
});

test("M2 with every part", () => {
  expect(
    unreadableBootNotice({
      count: 3,
      groups: ["policy", "chatops"],
      connectors: ["github", "slack"],
      reenter: ["openai.api_key"],
    }),
  ).toBe(
    "vault: 3 saved secret(s) were stored by a different Nimbus build and this build cannot read them (macOS keychain). New keys were generated for: policy signing key, ChatOps channel salt. Sign in again to: github, slack. Re-enter: openai.api_key. Run nimbus doctor for the commands.",
  );
});

test("M2 omits empty parts", () => {
  expect(unreadableBootNotice({ count: 1, groups: [], connectors: ["github"], reenter: [] })).toBe(
    "vault: 1 saved secret(s) were stored by a different Nimbus build and this build cannot read them (macOS keychain). Sign in again to: github. Run nimbus doctor for the commands.",
  );
});

test("M3 exact line per group", () => {
  expect(regeneratedNotice("policy")).toBe(
    "vault: the policy signing key could not be read, so Nimbus generated a new one. Policies signed with the old key must be signed again, and peers that pinned it must pin the new one.",
  );
  expect(regeneratedNotice("share")).toBe(
    "vault: the share signing key could not be read, so Nimbus generated a new one. Shares and receipts made before now carry the old public key.",
  );
  expect(regeneratedNotice("toolgen")).toBe(
    "vault: the generated-tool signing key could not be read, so Nimbus generated a new one. Saved generated tools are disabled until you save them again.",
  );
  expect(regeneratedNotice("federation")).toBe(
    "vault: the team identity key could not be read, so Nimbus generated a new one. Paired peers must pair again: nimbus team pair.",
  );
  expect(regeneratedNotice("chatops")).toBe(
    "vault: the ChatOps channel salt could not be read, so Nimbus generated a new one. Channel hashes before and after now differ.",
  );
  expect(regeneratedNotice("backup")).toBe(
    "vault: the backup recovery phrase could not be read. Your next nimbus data export shows a new phrase; backups made before need the old one.",
  );
});

test("M4 names the connector", () => {
  expect(connectorUnreadableDetail("github")).toBe(
    "Nimbus cannot read this connector's saved credential: a different Nimbus build stored it (macOS keychain). Sign in again: nimbus connector auth github",
  );
});

test("labels cover the six groups and no other", () => {
  expect(Object.keys(REGENERATE_GROUP_LABEL).sort()).toEqual(
    ["backup", "chatops", "federation", "policy", "share", "toolgen"].sort(),
  );
  expect(REGENERATE_GROUP_LABEL.toolgen).toBe("generated-tool signing key");
  expect(REGENERATE_GROUP_LABEL.federation).toBe("team identity key");
});

test("every group label is exact", () => {
  expect(REGENERATE_GROUP_LABEL).toEqual({
    policy: "policy signing key",
    share: "share signing key",
    toolgen: "generated-tool signing key",
    federation: "team identity key",
    chatops: "ChatOps channel salt",
    backup: "backup recovery phrase",
  });
});
