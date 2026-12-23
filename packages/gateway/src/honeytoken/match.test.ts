import { afterEach, describe, expect, test } from "bun:test";
import { bytesToHex } from "@noble/hashes/utils.js";
import { type HoneytokenKind, newDecoy } from "./decoy.ts";
import {
  findHoneytokens,
  findHoneytokensIn,
  honeytokenHash,
  redactHoneytokens,
  redactHoneytokensIn,
  setActiveHoneytokens,
} from "./match.ts";

const SALT = new Uint8Array(32).fill(7);

/** Plants one decoy of each kind in memory and returns their values by variable name. */
function planted(...kinds: HoneytokenKind[]): Record<string, string> {
  const decoys = kinds.map((kind) => ({ id: `${kind}-1`, values: newDecoy(kind) }));
  setActiveHoneytokens(
    SALT,
    decoys.flatMap((d) =>
      d.values.map((v) => ({
        hash: bytesToHex(honeytokenHash(SALT, v.value)),
        honeytokenId: d.id,
        part: v.part,
      })),
    ),
  );
  return Object.fromEntries(decoys.flatMap((d) => d.values.map((v) => [v.name, v.value])));
}

afterEach(() => setActiveHoneytokens(undefined));

describe("findHoneytokens", () => {
  test("finds every value on the line it is planted as", () => {
    for (let i = 0; i < 200; i++) {
      for (const [name, value] of Object.entries(planted("github", "aws"))) {
        const id = name.startsWith("GITHUB") ? "github-1" : "aws-1";
        expect(findHoneytokens(`${name}=${value}\n`)).toEqual([id]);
        expect(findHoneytokens(JSON.stringify({ text: `x\n${name}="${value}"` }))).toEqual([id]);
        expect(findHoneytokens(`https://x.example/?q=${encodeURIComponent(value)}&a=1`)).toEqual([
          id,
        ]);
      }
    }
  });

  test("in a URL, a path or a sum, where / and + stand beside it", () => {
    for (const value of Object.values(planted("github", "aws"))) {
      const around = [`/${value}`, `${value}/`, `a+${value}`, `s3://b/${value}/k`, `${value}+b`];
      for (const text of [...around, `https://x.example/c/${value}`, `/c%2F${value}%2Fd`]) {
        expect(findHoneytokens(text)).toHaveLength(1);
      }
    }
  });

  test("a credential of the same shape that was not planted is not one", () => {
    planted("github", "aws");
    for (const kind of ["github", "aws"] as const) {
      for (const v of newDecoy(kind)) expect(findHoneytokens(`k=${v.value}`)).toEqual([]);
    }
    expect(
      findHoneytokens("a commit 3f786850e387550fdab836ed7e6dc881de23001b, 100% done %zz \\"),
    ).toEqual([]);
  });

  test("a real-looking prefix before the value does not hide it", () => {
    const { GITHUB_TOKEN_BACKUP: gh = "", AWS_ACCESS_KEY_ID_BACKUP: key = "" } = planted(
      "github",
      "aws",
    );
    expect(findHoneytokens(`ghp_${gh}`)).toEqual(["github-1"]);
    expect(findHoneytokens(`AKIA${key}`)).toEqual(["aws-1"]);
  });

  test("nothing is found when none is planted, or for a kind that is not", () => {
    const { GITHUB_TOKEN_BACKUP: gh = "" } = planted("github");
    planted("aws");
    expect(findHoneytokens(gh)).toEqual([]);
    setActiveHoneytokens(undefined);
    expect(findHoneytokensIn({ gh })).toEqual([]);
  });

  test("a megabyte with ten thousand look-alikes is read within two seconds", () => {
    planted("aws", "github");
    const text = Array.from({ length: 10_000 }, () => newDecoy("aws")[1]?.value)
      .join(" ")
      .padEnd(1_000_000, " %20");
    const t0 = performance.now();
    expect(findHoneytokens(text)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe("redaction", () => {
  test("replaces the value where it stands, encoded or not, and nothing else", () => {
    const { AWS_SECRET_ACCESS_KEY_BACKUP: secret = "", GITHUB_TOKEN_BACKUP: gh = "" } = planted(
      "github",
      "aws",
    );
    expect(redactHoneytokens(`a=${secret} 50% b=${gh}!`)).toBe("a=[REDACTED] 50% b=[REDACTED]!");
    const encoded = [...secret].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("");
    expect(redactHoneytokens(`q=${encoded}&x=%20`)).toBe("q=[REDACTED]&x=%20");
    expect(redactHoneytokens(`"${gh.replace("g", "\\u0067")}"`)).toBe('"[REDACTED]"');
  });

  test("a value with none comes back as the same object", () => {
    const { GITHUB_TOKEN_BACKUP: gh = "" } = planted("github");
    const clean = { a: ["x"], n: 1 };
    expect(redactHoneytokensIn(clean)).toBe(clean);
    expect(redactHoneytokensIn({ a: [gh, 2], [gh]: null })).toEqual({
      a: ["[REDACTED]", 2],
      "[REDACTED]": null,
    });
  });

  test("a cycle and an error are read", () => {
    const { GITHUB_TOKEN_BACKUP: gh = "" } = planted("github");
    const loop: Record<string, unknown> = { e: new Error(`bad ${gh}`) };
    loop["self"] = loop;
    expect(findHoneytokensIn(loop)).toEqual(["github-1"]);
    const copy = redactHoneytokensIn(loop) as { e: { message: string }; self: unknown };
    expect(copy.e.message).toBe("bad [REDACTED]");
    expect(copy.self).toBe(copy);
  });
});

test("a key named __proto__ stays in the redacted copy", () => {
  const { GITHUB_TOKEN_BACKUP: token } = planted("github");
  const copy = redactHoneytokensIn(JSON.parse(`{"__proto__":{"a":1},"t":"${token}"}`));
  expect(JSON.stringify(copy)).toBe('{"__proto__":{"a":1},"t":"[REDACTED]"}');
});

test("keys that read the same once redacted all stay", () => {
  const { GITHUB_TOKEN_BACKUP: token = "" } = planted("github");
  const copy = redactHoneytokensIn({ [token]: "a", "[REDACTED]": "b", "[REDACTED]#2": "c" });
  expect(Object.values(copy)).toEqual(["a", "b", "c"]);
  const named = Object.assign(new Error(token), { name: "Mine" });
  expect(Object.keys(redactHoneytokensIn(named) as object)).toEqual(["name", "message", "stack"]);
});

test("the text of a URL object is read and replaced", () => {
  const { GITHUB_TOKEN_BACKUP: token } = planted("github");
  const url = new URL(`https://example.test/?key=${token}`);
  expect(findHoneytokensIn({ url })).toEqual(["github-1"]);
  expect(redactHoneytokensIn({ url }) as unknown).toEqual({
    url: "https://example.test/?key=[REDACTED]",
  });
});
