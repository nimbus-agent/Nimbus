import { expect, test } from "bun:test";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { replaceConnectorSecrets } from "./connector-vault-replace.ts";

/** A Vault that writes down each change, one step after it was asked for, and can refuse one. */
function vaultWith(entries: Record<string, string>, refuse?: string) {
  const store = new Map(Object.entries(entries));
  const log: string[] = [];
  let running = 0;
  const change = async (what: string, apply: () => void): Promise<void> => {
    running += 1;
    if (running > 1) log.push("two at once");
    await Promise.resolve();
    running -= 1;
    if (what === refuse) {
      refuse = undefined;
      throw new Error("the keychain is locked");
    }
    log.push(what);
    apply();
  };
  const vault: NimbusVault = {
    get: async (k) => store.get(k) ?? null,
    listKeys: async () => [...store.keys()],
    set: (k, v) => change(`${k}=${v}`, () => store.set(k, v)),
    delete: (k) => change(`-${k}`, () => store.delete(k)),
  };
  return { vault, log, stored: () => Object.fromEntries(store) };
}

const next = (base: string, token: string | null) => ({
  addresses: { base_url: base, alertmanager_url: null },
  secrets: { token, username: null, password: null },
});

test("of two sign-ins at once the later one stands, with nothing of the other", async () => {
  const v = vaultWith({ "prometheus.base_url": "https://old", "prometheus.token": "old" });
  const first = replaceConnectorSecrets(v.vault, "prometheus", next("https://a", "tok-a"));
  const second = replaceConnectorSecrets(v.vault, "prometheus", next("https://b", null));
  await Promise.all([first, second]);
  expect(v.log).not.toContain("two at once");
  expect(v.stored()).toEqual({ "prometheus.base_url": "https://b" });
});

test("a sign-in that fails does not stop the next one", async () => {
  const v = vaultWith({}, "prometheus.token=tok-a");
  const first = replaceConnectorSecrets(v.vault, "prometheus", next("https://a", "tok-a"));
  const second = replaceConnectorSecrets(v.vault, "prometheus", next("https://b", "tok-b"));
  await expect(first).rejects.toThrow("the keychain is locked");
  await second;
  expect(v.stored()).toEqual({ "prometheus.base_url": "https://b", "prometheus.token": "tok-b" });
});

test("old secrets go before the address changes, new ones come after it", async () => {
  const v = vaultWith({
    "prometheus.base_url": "https://old",
    "prometheus.alertmanager_url": "https://am",
    "prometheus.username": "me",
    "prometheus.password": "pw",
  });
  await replaceConnectorSecrets(v.vault, "prometheus", next("https://new", "tok"));
  expect(v.log).toEqual([
    "-prometheus.username",
    "-prometheus.password",
    "prometheus.base_url=https://new",
    "-prometheus.alertmanager_url",
    "prometheus.token=tok",
  ]);
  expect(v.stored()).toEqual({ "prometheus.base_url": "https://new", "prometheus.token": "tok" });
});

test.each([
  "-prometheus.password",
  "prometheus.base_url=https://new",
  "-prometheus.alertmanager_url",
  "prometheus.token=tok",
])(
  "when %s fails, everything is as it was, and never an old secret beside the new address",
  async (step) => {
    const before = {
      "prometheus.base_url": "https://old",
      "prometheus.alertmanager_url": "https://am",
      "prometheus.username": "me",
      "prometheus.password": "pw",
    };
    const v = vaultWith(before, step);
    await expect(
      replaceConnectorSecrets(v.vault, "prometheus", next("https://new", "tok")),
    ).rejects.toThrow("the keychain is locked");
    expect(v.stored()).toEqual(before);
    expect(v.log).not.toContain("two at once");
    const secretsBack = v.log.indexOf("prometheus.username=me");
    if (secretsBack >= 0 && v.log.includes("prometheus.base_url=https://new")) {
      expect(v.log.indexOf("prometheus.base_url=https://old")).toBeLessThan(secretsBack);
    }
  },
);

test("when the old address cannot be put back either, the old secrets stay away", async () => {
  const v = vaultWith({ "prometheus.base_url": "https://old", "prometheus.token": "old" });
  const { set } = v.vault;
  v.vault.set = (k, value) =>
    value === "https://new" || !k.endsWith("url")
      ? k.endsWith("token") && value === "tok"
        ? Promise.reject(new Error("full"))
        : set(k, value)
      : Promise.reject(new Error("full"));
  await expect(
    replaceConnectorSecrets(v.vault, "prometheus", next("https://new", "tok")),
  ).rejects.toThrow("full");
  expect(v.stored()).toEqual({ "prometheus.base_url": "https://new" });
});
