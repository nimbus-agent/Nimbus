import { describe, expect, test } from "bun:test";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import type { VerifiedDependency } from "./registry-dependency-fetcher.ts";
import { verifiedPublisherFields } from "./verified-dependency-fields.ts";

const key = Buffer.alloc(32, 3).toString("base64");
const oldKey = Buffer.alloc(32, 4).toString("base64");
const permissions = { network: ["api.example.com"], filesystem: { read: [], write: [] } };

function dependency(patch: Record<string, unknown>): VerifiedDependency {
  return {
    publisherKey: key,
    publisherChange: null,
    verifiedPublisher: null,
    manifest: { permissions },
    ...patch,
  } as unknown as VerifiedDependency;
}

describe("verifiedPublisherFields", () => {
  test("an unsigned manifest has no publisher, badge or key change", () => {
    expect(verifiedPublisherFields(dependency({}))).toEqual({ publisher: null, permissions });
  });

  test("a signed one shows the index key's fingerprint, the badge and the key change", () => {
    const fields = verifiedPublisherFields(
      dependency({
        manifest: { permissions, publisher: { id: "acme", key } },
        verifiedPublisher: { github: "acme", verifiedAt: "2026-11-01T00:00:00Z" },
        publisherChange: {
          change: { from: [publisherKeyFingerprint(oldKey)], to: publisherKeyFingerprint(key) },
          via: "rotation",
        },
      }),
    );
    expect(fields.publisher).toEqual({ id: "acme", fingerprint: publisherKeyFingerprint(key) });
    expect(fields.publisherBadge).toBe("Verified publisher: @acme (verified 2026-11-01)");
    expect(fields.publisherChange).toMatchObject({ via: "rotation" });
    expect(fields.publisherChangeNote).toContain(publisherKeyFingerprint(key));
  });
});
