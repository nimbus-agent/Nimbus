/** Deterministic `.tgz` packer for registry extension packages. */
import { create } from "tar";
import { listPackageFiles } from "./package-set.ts";

/**
 * Pack the package file set of `srcDir` into `outFile`. Files only, sorted by UTF-16 code unit with
 * `/` separators. Normalised so the same tree yields the same bytes within one runtime: mtime fixed
 * at epoch 0 and uid/gid/uname/gname dropped (`portable`), every file mode forced to 0o644 (via the
 * `onWriteEntry` hook, which runs before the header is built, so umask and Windows-vs-POSIX modes
 * cannot leak; the executable bit is not preserved), and the gzip level pinned.
 *
 * Two runtimes can differ: Node and Bun gzip the same tar into different deflate streams. So pack
 * once and hand the file on (`nimbus extension pack`); never compare a hash across runtimes.
 */
export async function packExtensionDir(srcDir: string, outFile: string): Promise<void> {
  const files = listPackageFiles(srcDir);
  await create(
    {
      gzip: { level: 9 },
      file: outFile,
      cwd: srcDir,
      portable: true,
      mtime: new Date(0),
      noDirRecurse: true,
      onWriteEntry: (entry) => {
        // tar 8: `mode` is the permission bits only, and the header is built from it after this hook.
        entry.mode = 0o644;
      },
    },
    files,
  );
}
