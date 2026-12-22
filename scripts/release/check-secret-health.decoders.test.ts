import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { decodeGpgExpiry, decodePkcs12Expiry } from "./check-secret-health/cert-decoders.ts";

/** gpg and openssl are faked: no key material and no real tool is needed. */

const ENV = "NIMBUS_TEST_CERT_PAYLOAD";
const spies: { mockRestore: () => void }[] = [];
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore();
  delete process.env[ENV];
});

function which(path: string | null): void {
  spies.push(spyOn(Bun, "which").mockReturnValue(path));
}

/** Each spawn takes the next `[exitCode, stdout]`. */
function children(...runs: [number, string][]): void {
  const spawn = () => {
    const [code, out] = runs.shift() ?? [1, ""];
    return {
      exited: Promise.resolve(code),
      stdout: new Response(out).body,
      stdin: { write: () => 0, end: async () => 0 },
    };
  };
  spies.push(spyOn(Bun, "spawn").mockImplementation(spawn as never));
}

describe.each([
  ["gpg", decodeGpgExpiry],
  ["openssl", decodePkcs12Expiry],
])("the %s decoder", (_tool, decode) => {
  test("answers null without the tool or without a payload", async () => {
    which(null);
    expect(await decode(ENV, "P")).toBeNull();
    which("tool");
    expect(await decode(ENV, "P")).toBeNull();
    process.env[ENV] = "";
    expect(await decode(ENV, "P")).toBeNull();
  });

  test("answers null when a child fails or cannot start", async () => {
    which("tool");
    process.env[ENV] = "cGF5bG9hZA==";
    children([1, ""], [1, ""]);
    expect(await decode(ENV, "P")).toBeNull();
    spies.push(
      spyOn(Bun, "spawn").mockImplementation((() => {
        throw new Error("no spawn");
      }) as never),
    );
    expect(await decode(ENV, "P")).toBeNull();
  });
});

describe("what the decoders read", () => {
  test("gpg takes the first signing subkey that has an expiry", async () => {
    which("gpg");
    process.env[ENV] = "armored";
    children(
      [0, ""],
      [0, "pub:u:1:1:k:1:5:\nsub:u:1:1:k:1::\nsub:u:1:1:k:1:x:\nsub:u:1:1:k:1:86400:\n"],
    );
    expect(await decodeGpgExpiry(ENV, "P")).toEqual(new Date(86_400_000));
  });

  test("gpg answers null when listing fails or no subkey expires", async () => {
    which("gpg");
    process.env[ENV] = "armored";
    children([0, ""], [2, ""]);
    expect(await decodeGpgExpiry(ENV, "P")).toBeNull();
    children([0, ""], [0, "pub:u:\n"]);
    expect(await decodeGpgExpiry(ENV, "P")).toBeNull();
  });

  test("openssl reads notAfter, and answers null without it", async () => {
    which("openssl");
    process.env[ENV] = "cGF5bG9hZA==";
    children([0, ""], [0, "notAfter=Jan  2 00:00:00 2030 GMT\n"]);
    expect(await decodePkcs12Expiry(ENV, "P")).toEqual(new Date("2030-01-02T00:00:00Z"));
    children([0, ""], [0, "nothing"]);
    expect(await decodePkcs12Expiry(ENV, "P")).toBeNull();
  });
});
