/**
 * The eval suite format: `evals/<name>.eval.json`, direct children of `evals/` only. A frozen
 * schema (unknown keys are refused) so a suite means the same thing to every judge. Pure: no Bun,
 * no gateway imports. A suite that fails to parse refuses with `ERR_REGISTRY_EVAL_SUITE_INVALID`.
 */

import { EVALS_DIR } from "./package-set.ts";

export {
  evalSuitesFromFiles,
  loadEvalSuites,
  readEvalPackageFiles,
  readExactly,
} from "./eval-suite/package-files.ts";
export {
  assertKeys,
  checkString,
  decodeSuite,
  EVAL_RUBRIC_KINDS,
  EVAL_SUITE_FORMAT,
  type EvalCase,
  type EvalExpect,
  type EvalRubricKind,
  type EvalSuite,
  isEvalSuiteFile,
  isPlainObject,
  jsonDepth,
  NAME_MAX,
  parseCaseHead,
  parseEvalSuite,
  parseEvalSuites,
  parseInput,
  refuse,
  TOOL_MAX,
} from "./eval-suite/suite-schema.ts";
export { EVALS_DIR };
