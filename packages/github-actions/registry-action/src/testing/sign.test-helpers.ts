import { beforeEach } from "bun:test";
import { signIndex, validatePublish } from "../../../../registry-format/src/index.ts";
import * as gitTree from "../git-tree.ts";
import { runSign, type SignDeps } from "../sign.ts";
import { recordingIo, setupRegistryCopies } from "./registry-fixture.test-helpers.ts";
import {
  makeExtension,
  pushMaintainer,
  ROOT_KEY_INPUT,
  syncMaintainer,
  writePublish,
} from "./registry-repo.ts";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupSignTests() {
  const copies = setupRegistryCopies("nimbus-registry-sign-");
  const { seen, io } = recordingIo();

  let validated: number;

  beforeEach(() => {
    seen.reset();
    validated = 0;
  });

  function deps(extra: Partial<SignDeps> = {}): SignDeps {
    return {
      git: gitTree,
      io,
      tmpdir: () => copies.scratch,
      sign: signIndex,
      validate: async (...args) => {
        validated++;
        return validatePublish(...args);
      },
      ...extra,
    };
  }

  const sign = (extra: Partial<SignDeps> = {}, rootKey = ROOT_KEY_INPUT): Promise<void> =>
    runSign({ workspace: copies.repo.workspace, rootKey }, deps(extra));

  async function mergePublish(o: Parameters<typeof makeExtension>[1] = {}): Promise<void> {
    syncMaintainer(copies.repo, "main");
    writePublish(copies.repo.maintainer, await makeExtension(copies.scratch, o));
    pushMaintainer(copies.repo, "main", "merge publish");
  }

  return {
    get tmp() {
      return copies.tmp;
    },
    get scratch() {
      return copies.scratch;
    },
    get repo() {
      return copies.repo;
    },
    get warnings() {
      return seen.warnings;
    },
    set warnings(value: string[]) {
      seen.warnings = value;
    },
    get summaries() {
      return seen.summaries;
    },
    set summaries(value: string[]) {
      seen.summaries = value;
    },
    get validated() {
      return validated;
    },
    set validated(value: typeof validated) {
      validated = value;
    },
    deps,
    sign,
    mergePublish,
  };
}
