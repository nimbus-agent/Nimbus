/** `*` and `?` matching for file names, without a regular expression (no backtracking blow-up). */

type Match = (patternPart: string, textPart: string) => boolean;

/** Two-pointer wildcard match: `star` matches any run of parts, `same` compares one part. */
function wildcard(
  pattern: readonly string[],
  text: readonly string[],
  star: string,
  same: Match,
): boolean {
  let p = 0;
  let t = 0;
  let starAt = -1;
  let resume = 0;
  while (t < text.length) {
    const part = pattern[p];
    if (part === star) {
      starAt = p;
      resume = t;
      p += 1;
    } else if (part !== undefined && same(part, text[t] as string)) {
      p += 1;
      t += 1;
    } else if (starAt >= 0) {
      p = starAt + 1;
      resume += 1;
      t = resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === star) p += 1;
  return p === pattern.length;
}

const sameChar: Match = (p, t) => p === "?" || p === t;

/** One path segment: `*` and `?` never cross a `/`. */
const sameSegment: Match = (p, t) => wildcard(Array.from(p), Array.from(t), "*", sameChar);

function fold(value: string): string {
  return value.normalize("NFC").toLowerCase();
}

/**
 * The test a found file must pass. `*` and `?` are wildcards; without either the pattern is
 * "contains". Letter case is ignored. A pattern with a `/` is matched against the path below the
 * folder, any other against the name. A `**` segment matches any number of folders.
 */
export function compileNamePattern(pattern: string): (relPath: string, name: string) => boolean {
  const wanted = fold(
    pattern
      .trim()
      .replaceAll("\\", "/")
      .replace(/^(?:\.?\/)+/, ""),
  );
  const onPath = wanted.includes("/");
  const wild = wanted.includes("*") || wanted.includes("?");
  const segments = wanted.split("/");
  return (relPath, name) => {
    const target = fold(onPath ? relPath : name);
    if (!wild) return target.includes(wanted);
    return wildcard(segments, target.split("/"), "**", sameSegment);
  };
}
