/**
 * `bun run bench:search-quality`: how often search puts the right demo item near the top, with the
 * real embedding model. The first run downloads the model unless NIMBUS_EMBEDDING_MODEL_DIR has it.
 * `--misses` also lists the questions whose answer was not first.
 */

import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLocalEmbedder } from "../../../src/embedding/model.ts";
import { type Mode, openDemoIndex } from "./demo-index.ts";
import { QUESTIONS } from "./questions.ts";
import { ofKind, type Ranked, rankOf, type Score, score } from "./score.ts";

const cell = (s: Score): string =>
  `${s.mrr.toFixed(3)}  first ${String(s.first).padStart(2)}/${String(s.questions)}  in top 10 ${String(s.found).padStart(2)}/${String(s.questions)}`;

const print = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const embedder = await createLocalEmbedder({ cacheDir: join(tmpdir(), "nimbus-bench-models") });
const index = await openDemoIndex(embedder);
try {
  print(`${String(QUESTIONS.length)} questions, ${String(index.items)} items, ${embedder.model}`);
  let overall = 0;
  for (const mode of ["keyword", "vector", "both"] as const satisfies readonly Mode[]) {
    const ranked: Ranked[] = await Promise.all(
      QUESTIONS.map(async (q) => rankOf(q, await index.search(mode, q.query))),
    );
    const all = score(ranked);
    if (mode === "both") overall = all.mrr;
    print(`\n${mode.padEnd(10)} ${cell(all)}`);
    for (const kind of ["words", "meaning", "question"] as const) {
      print(`  ${kind.padEnd(8)} ${cell(score(ofKind(ranked, kind)))}`);
    }
    if (process.argv.includes("--misses")) {
      for (const r of ranked.filter((x) => x.rank !== 1)) {
        print(`    ${String(r.rank ?? "-").padStart(2)}  ${r.question.query}`);
      }
    }
  }
  print(`\nScore: ${overall.toFixed(3)} (search as shipped, MRR@10; 1 is best)`);
} finally {
  index.close();
}
