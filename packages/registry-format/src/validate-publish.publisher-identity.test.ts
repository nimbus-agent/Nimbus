import { describe, expect, test } from "bun:test";
import { publisherKeyFingerprint } from "./fingerprint.ts";
import { publicKeyFromSeed } from "./sign.ts";
import {
  enc,
  entryFor,
  expectRefused,
  indexOf,
  KEY,
  NO_NS,
  NS,
  OTHER_KEY,
  OTHER_SEED,
  refusal,
  request,
  revokeKey,
  rotateKey,
  SEED,
  setupValidatePublishTests,
  signedManifest,
} from "./testing/validate-publish.test-helpers.ts";
import { validatePublish } from "./validate-publish.ts";

const scene = setupValidatePublishTests();
const { candidate } = scene;

describe("validatePublish", () => {
  test("a publish-request version that differs from the manifest is refused", async () => {
    await expectRefused(
      validatePublish(
        await candidate({ req: request({ version: "2.0.0" }) }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_PUBLISH_REQUEST_INVALID",
      "2.0.0",
    );
  });

  // Rule 4
  test("an unsigned manifest is refused", async () => {
    const manifest = await signedManifest({ unsigned: true });
    await expectRefused(
      validatePublish(await candidate({ manifest }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_SIGNATURE_INVALID",
      "publisher",
    );
  });

  test("a manifest whose signature does not verify with its own key is refused", async () => {
    const good = JSON.parse(new TextDecoder().decode(await signedManifest())) as Record<
      string,
      unknown
    >;
    good["name"] = "Tampered";
    const manifest = enc(JSON.stringify(good));
    await expectRefused(
      validatePublish(await candidate({ manifest }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_SIGNATURE_INVALID",
      "does not verify",
    );
  });

  // Rule 5
  test("a publish-request fingerprint for another key is refused", async () => {
    await expectRefused(
      validatePublish(
        await candidate({
          req: request({ publisherFingerprint: publisherKeyFingerprint(OTHER_KEY) }),
        }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_PUBLISH_REQUEST_INVALID",
      "publisherFingerprint",
    );
  });

  // Rule 6
  test("an id outside the publisher's namespace is refused when the registry requires it", async () => {
    const manifest = await signedManifest({ id: "echo" });
    const c = await candidate({ manifest, dirId: "echo", req: request({ id: "echo" }) });
    await expectRefused(
      validatePublish(c, await indexOf(), NS, scene.work),
      "ERR_REGISTRY_NAMESPACE_REQUIRED",
      "acme/",
    );
    // ...and accepted when it does not.
    expect((await validatePublish(c, await indexOf(), NO_NS, scene.work)).id).toBe("echo");
  });

  // Rule 7
  test("an id that yields no valid service id is refused", async () => {
    const id = `acme/${"x".repeat(70)}`;
    const manifest = await signedManifest({ id });
    await expectRefused(
      validatePublish(
        await candidate({ manifest, dirId: id, req: request({ id }) }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_MANIFEST_INVALID",
      "service id",
    );
  });

  // Rule 8
  test("a new id whose service id prefix-collides with an indexed id is refused", async () => {
    // ext_acme_echo (indexed) vs ext_acme_echo_x (candidate): an `_` boundary collision.
    const id = "acme/echo-x";
    const signed = await indexOf({ "acme/echo": entryFor("acme/echo", "acme", KEY, ["1.0.0"]) });
    const manifest = await signedManifest({ id });
    await expectRefused(
      validatePublish(
        await candidate({ manifest, dirId: id, req: request({ id }) }),
        signed,
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_SERVICE_ID_COLLISION",
      "acme/echo",
    );
  });

  test("a new id that only differs by punctuation from an indexed id is refused", async () => {
    const id = "acme/echo.x";
    const signed = await indexOf({
      "acme/echo_x": entryFor("acme/echo_x", "acme", KEY, ["1.0.0"]),
    });
    const manifest = await signedManifest({ id });
    await expectRefused(
      validatePublish(
        await candidate({ manifest, dirId: id, req: request({ id }) }),
        signed,
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_SERVICE_ID_COLLISION",
      "ext_acme_echo_x",
    );
  });

  // Rule 9
  test("validator refuses a second key for an existing publisher id across extensions", async () => {
    // A DIFFERENT, new extension id; the publisher id is already bound to another key elsewhere.
    const signed = await indexOf({
      "acme/other": entryFor("acme/other", "acme", OTHER_KEY, ["1.0.0"]),
    });
    await expectRefused(
      validatePublish(await candidate(), signed, NS, scene.work),
      "ERR_REGISTRY_PUBLISHER_KEY_CONFLICT",
      "acme/other",
    );
  });

  test("a new version of an indexed id under another publisher is refused", async () => {
    const signed = await indexOf({ echo: entryFor("echo", "beta-corp", OTHER_KEY, ["0.9.0"]) });
    const manifest = await signedManifest({ id: "echo" });
    await expectRefused(
      validatePublish(
        await candidate({ manifest, dirId: "echo", req: request({ id: "echo" }) }),
        signed,
        NO_NS,
        scene.work,
      ),
      "ERR_REGISTRY_PUBLISHER_KEY_CONFLICT",
      "beta-corp",
    );
  });

  describe("rule 9 follows the publisher's key rotations", () => {
    test("a version signed by the key a rotation reaches is accepted", async () => {
      const signed = await indexOf(
        { "acme/echo": entryFor("acme/echo", "acme", OTHER_KEY, ["0.9.0"]) },
        [await rotateKey(OTHER_SEED, KEY)],
      );
      const v = await validatePublish(await candidate(), signed, NS, scene.work);
      expect(v.publisher.key).toBe(KEY);
      expect(v.newId).toBe(false);
    });

    test("a new extension of a publisher whose sibling is still bound to the old key is accepted", async () => {
      const signed = await indexOf(
        { "acme/other": entryFor("acme/other", "acme", OTHER_KEY, ["1.0.0"]) },
        [await rotateKey(OTHER_SEED, KEY)],
      );
      expect((await validatePublish(await candidate(), signed, NS, scene.work)).newId).toBe(true);
    });

    test("after a rotation, a publish still signed by the old key is refused as superseded", async () => {
      const signed = await indexOf(
        {
          "acme/echo": entryFor("acme/echo", "acme", KEY, ["0.9.0"]),
          "acme/other": entryFor("acme/other", "acme", OTHER_KEY, ["1.0.0"]),
        },
        [await rotateKey(OTHER_SEED, KEY)],
      );
      const manifest = await signedManifest({
        seed: OTHER_SEED,
        id: "acme/other",
        version: "1.1.0",
      });
      await expectRefused(
        validatePublish(
          await candidate({
            manifest,
            dirId: "acme/other",
            dirVersion: "1.1.0",
            req: request({
              id: "acme/other",
              version: "1.1.0",
              publisherFingerprint: publisherKeyFingerprint(OTHER_KEY),
            }),
          }),
          signed,
          NS,
          scene.work,
        ),
        "ERR_REGISTRY_PUBLISHER_KEY_CONFLICT",
        `superseded by ${publisherKeyFingerprint(KEY)}`,
      );
    });

    test("an unrelated key is refused with the --statement hint", async () => {
      const signed = await indexOf({
        "acme/echo": entryFor("acme/echo", "acme", OTHER_KEY, ["0.9.0"]),
      });
      await expectRefused(
        validatePublish(await candidate(), signed, NS, scene.work),
        "ERR_REGISTRY_PUBLISHER_KEY_CONFLICT",
        "--statement",
      );
    });

    test("a fork refuses both keys", async () => {
      const third = Buffer.from(publicKeyFromSeed(new Uint8Array(32).fill(11))).toString("base64");
      const signed = await indexOf(
        { "acme/echo": entryFor("acme/echo", "acme", OTHER_KEY, ["0.9.0"]) },
        [await rotateKey(OTHER_SEED, KEY), await rotateKey(OTHER_SEED, third)],
      );
      await expectRefused(
        validatePublish(await candidate(), signed, NS, scene.work),
        "ERR_REGISTRY_PUBLISHER_KEY_CONFLICT",
        "fork",
      );
    });

    test("a revoked key is refused, for a known and for a new publisher", async () => {
      const known = await indexOf({ "acme/echo": entryFor("acme/echo", "acme", KEY, ["0.9.0"]) }, [
        await revokeKey(SEED),
      ]);
      await expectRefused(
        validatePublish(await candidate(), known, NS, scene.work),
        "ERR_REGISTRY_PUBLISHER_KEY_REVOKED",
        publisherKeyFingerprint(KEY),
      );
      const fresh = await indexOf({}, [await revokeKey(SEED)]);
      await expectRefused(
        validatePublish(await candidate(), fresh, NS, scene.work),
        "ERR_REGISTRY_PUBLISHER_KEY_REVOKED",
        publisherKeyFingerprint(KEY),
      );
    });

    test("the first version under a rotated key must be stable, so default installs keep working", async () => {
      const signed = await indexOf(
        { "acme/echo": entryFor("acme/echo", "acme", OTHER_KEY, ["0.9.0"]) },
        [await rotateKey(OTHER_SEED, KEY)],
      );
      await expectRefused(
        validatePublish(
          await candidate({ req: request({ channel: "beta" }) }),
          signed,
          NS,
          scene.work,
        ),
        "ERR_REGISTRY_PUBLISHER_KEY_CONFLICT",
        "stable",
      );
    });

    test("a new extension under a rotated key may start on beta", async () => {
      const signed = await indexOf(
        { "acme/other": entryFor("acme/other", "acme", OTHER_KEY, ["1.0.0"]) },
        [await rotateKey(OTHER_SEED, KEY)],
      );
      const v = await validatePublish(
        await candidate({ req: request({ channel: "beta" }) }),
        signed,
        NS,
        scene.work,
      );
      expect(v.channel).toBe("beta");
    });

    test("a chain that ends in a revoked key says so, instead of naming an empty current key", async () => {
      const signed = await indexOf(
        { "acme/echo": entryFor("acme/echo", "acme", OTHER_KEY, ["0.9.0"]) },
        [await rotateKey(OTHER_SEED, KEY), await revokeKey(SEED)],
      );
      const third = new Uint8Array(32).fill(11);
      const thirdKey = Buffer.from(publicKeyFromSeed(third)).toString("base64");
      const manifest = await signedManifest({ seed: third });
      const e = await refusal(
        validatePublish(
          await candidate({
            manifest,
            req: request({ publisherFingerprint: publisherKeyFingerprint(thirdKey) }),
          }),
          signed,
          NS,
          scene.work,
        ),
      );
      expect(e.code).toBe("ERR_REGISTRY_PUBLISHER_KEY_CONFLICT");
      expect(e.detail).toContain("has no current key");
      expect(e.detail).not.toContain("superseded by ;");
    });

    test("a brand-new publisher with no statements is accepted", async () => {
      expect(
        (await validatePublish(await candidate(), await indexOf(), NS, scene.work)).newId,
      ).toBe(true);
    });
  });
});
