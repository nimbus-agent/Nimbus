import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_ENTRY_COUNT, MAX_EVAL_SUITE_FILE_BYTES, MAX_MANIFEST_BYTES } from "./caps.ts";
import { RegistryError, type RegistryErrorCode } from "./errors.ts";
import { loadEvalSuites, readEvalPackageFiles, readExactly } from "./eval-suite.ts";
import { expectRefused, suiteWith } from "./testing/eval-suite.test-helpers.ts";

const CAN_SYMLINK = ((): boolean => {
  const probe = mkdtempSync(join(tmpdir(), "nimbus-symprobe-"));
  try {
    writeFileSync(join(probe, "a"), "a");
    symlinkSync(join(probe, "a"), join(probe, "b"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

describe("loadEvalSuites", () => {
  const goodText = JSON.stringify(suiteWith());

  test("no evals/ dir gives []", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-evals-"));
    try {
      expect(loadEvalSuites(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reads only direct *.eval.json children", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-evals-"));
    try {
      mkdirSync(join(root, "evals", "sub"), { recursive: true });
      writeFileSync(join(root, "evals", "a.eval.json"), goodText);
      writeFileSync(join(root, "evals", "fixture.txt"), "not json");
      writeFileSync(join(root, "evals", "sub", "b.eval.json"), "{bad");
      const out = loadEvalSuites(root);
      expect(out.map((s) => s.file)).toEqual(["evals/a.eval.json"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a directory named like a suite is refused", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-evals-"));
    try {
      mkdirSync(join(root, "evals", "d.eval.json"), { recursive: true });
      expectRefused(() => loadEvalSuites(root), "evals/d.eval.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(!CAN_SYMLINK)("a symlinked suite file is refused", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-evals-"));
    try {
      mkdirSync(join(root, "evals"));
      writeFileSync(join(root, "target.json"), goodText);
      symlinkSync(join(root, "target.json"), join(root, "evals", "a.eval.json"));
      expectRefused(() => loadEvalSuites(root), "symlink");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an oversized suite file is refused without being read", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-evals-"));
    try {
      mkdirSync(join(root, "evals"));
      writeFileSync(
        join(root, "evals", "big.eval.json"),
        Buffer.alloc(MAX_EVAL_SUITE_FILE_BYTES + 1, 0x20),
      );
      expectRefused(() => loadEvalSuites(root), "too large");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a wrong-case suite name is refused, not skipped", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-evals-"));
    try {
      mkdirSync(join(root, "evals"));
      writeFileSync(join(root, "evals", "x.Eval.json"), goodText);
      expectRefused(() => loadEvalSuites(root), "evals/x.Eval.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("evals that is a regular file is refused", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-evals-"));
    try {
      writeFileSync(join(root, "evals"), "x");
      expectRefused(() => loadEvalSuites(root), "directory");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(!CAN_SYMLINK)("a symlinked evals directory is refused", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-evals-"));
    try {
      mkdirSync(join(root, "real"));
      symlinkSync(join(root, "real"), join(root, "evals"), "junction");
      expectRefused(() => loadEvalSuites(root), "symlink");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function expectCode(fn: () => unknown, code: RegistryErrorCode, fragment: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(RegistryError);
  expect((caught as RegistryError).code).toBe(code);
  expect((caught as RegistryError).message).toContain(fragment);
}

describe("readEvalPackageFiles", () => {
  let root: string;
  const put = (rel: string, body: string | Uint8Array): void => {
    const p = join(root, ...rel.split("/"));
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, body);
  };
  const withRoot = (fn: () => void): void => {
    root = mkdtempSync(join(tmpdir(), "nimbus-pkgfiles-"));
    try {
      fn();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("returns the exact bytes of exactly the listed files", () => {
    withRoot(() => {
      const bin = new Uint8Array([0, 255, 0xef, 0xbb, 0xbf, 10, 13]);
      put("dist/index.js", bin);
      put("evals/a.eval.json", JSON.stringify(suiteWith()));
      put("nimbus.extension.json", "{}");
      put("README.md", "unlisted");
      const out = readEvalPackageFiles(root, [
        "dist/index.js",
        "evals/a.eval.json",
        "nimbus.extension.json",
      ]);
      expect([...out.keys()]).toEqual([
        "dist/index.js",
        "evals/a.eval.json",
        "nimbus.extension.json",
      ]);
      expect(new Uint8Array(out.get("dist/index.js") ?? [])).toEqual(bin);
      expect(new TextDecoder().decode(out.get("evals/a.eval.json"))).toBe(
        JSON.stringify(suiteWith()),
      );
    });
  });

  test("an empty list reads nothing", () => {
    withRoot(() => {
      expect(readEvalPackageFiles(root, []).size).toBe(0);
    });
  });

  test("a directory is refused as a non-regular file", () => {
    withRoot(() => {
      put("dist/index.js", "x");
      expectCode(
        () => readEvalPackageFiles(root, ["dist"]),
        "ERR_REGISTRY_PACKAGE_FILE_SET",
        "regular file",
      );
      mkdirSync(join(root, "evals", "d.eval.json"), { recursive: true });
      expectRefused(() => readEvalPackageFiles(root, ["evals/d.eval.json"]), "regular file");
    });
  });

  test.skipIf(!CAN_SYMLINK)("a symlink is refused, never followed", () => {
    withRoot(() => {
      put("target.js", "x");
      put("evals/real.json", JSON.stringify(suiteWith()));
      mkdirSync(join(root, "dist"));
      symlinkSync(join(root, "target.js"), join(root, "dist", "index.js"));
      symlinkSync(join(root, "evals", "real.json"), join(root, "evals", "a.eval.json"));
      expectCode(
        () => readEvalPackageFiles(root, ["dist/index.js"]),
        "ERR_REGISTRY_PACKAGE_FILE_SET",
        "symlink",
      );
      expectRefused(() => readEvalPackageFiles(root, ["evals/a.eval.json"]), "symlink");
    });
  });

  test("an oversized suite or manifest is refused before it is read", () => {
    withRoot(() => {
      put("evals/big.eval.json", Buffer.alloc(MAX_EVAL_SUITE_FILE_BYTES + 1, 0x20));
      put("nimbus.extension.json", Buffer.alloc(MAX_MANIFEST_BYTES + 1, 0x20));
      expectRefused(() => readEvalPackageFiles(root, ["evals/big.eval.json"]), "too large");
      expectCode(
        () => readEvalPackageFiles(root, ["nimbus.extension.json"]),
        "ERR_REGISTRY_PACKAGE_FILE_SET",
        "too large",
      );
    });
  });

  test("an unsafe, duplicate or excessive file list is refused before any read", () => {
    withRoot(() => {
      put("a.js", "x");
      for (const rel of ["../a.js", "/a.js", "dist//a.js", "dist\\a.js", "./a.js", ""]) {
        expectCode(
          () => readEvalPackageFiles(root, [rel]),
          "ERR_REGISTRY_PACKAGE_FILE_SET",
          "package-relative",
        );
      }
      expectCode(
        () => readEvalPackageFiles(root, ["a.js", "a.js"]),
        "ERR_REGISTRY_PACKAGE_FILE_SET",
        "duplicate",
      );
      const many = Array.from({ length: MAX_ENTRY_COUNT + 1 }, (_, i) => `f${String(i)}`);
      expectCode(
        () => readEvalPackageFiles(root, many),
        "ERR_REGISTRY_PACKAGE_FILE_SET",
        String(MAX_ENTRY_COUNT),
      );
    });
  });

  test("a missing file throws", () => {
    withRoot(() => {
      expect(() => readEvalPackageFiles(root, ["dist/nope.js"])).toThrow();
    });
  });
});

describe("readExactly", () => {
  const overflow = (): never => {
    throw new Error("grew");
  };
  const withFile = (body: string, fn: (path: string, fd: number) => void): void => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-exact-"));
    const path = join(root, "f");
    writeFileSync(path, body);
    const fd = openSync(path, "r");
    try {
      fn(path, fd);
    } finally {
      closeSync(fd);
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("reads exactly the fstat size", () => {
    withFile("hello", (_p, fd) => {
      const size = fstatSync(fd).size;
      expect(new TextDecoder().decode(readExactly(fd, size, overflow))).toBe("hello");
    });
  });

  test("an empty file reads as no bytes", () => {
    withFile("", (_p, fd) => {
      expect(readExactly(fd, 0, overflow).byteLength).toBe(0);
    });
  });

  test("a file that grew after its fstat is refused, never read past its size", () => {
    withFile("hello", (path, fd) => {
      const size = fstatSync(fd).size;
      appendFileSync(path, " and more");
      expect(() => readExactly(fd, size, overflow)).toThrow("grew");
    });
  });

  test("a file that shrank after its fstat yields the bytes that remain", () => {
    withFile("hello world", (path, fd) => {
      const size = fstatSync(fd).size;
      truncateSync(path, 5);
      expect(new TextDecoder().decode(readExactly(fd, size, overflow))).toBe("hello");
    });
  });

  test("readEvalPackageFiles reads a multi-chunk file whole through the exact-size loop", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-exact-"));
    try {
      writeFileSync(join(root, "README.md"), "x".repeat(70_000));
      expect(readEvalPackageFiles(root, ["README.md"]).get("README.md")?.byteLength).toBe(70_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
