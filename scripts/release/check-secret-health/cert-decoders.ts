/** Reads an expiry date out of a GPG key or a PKCS#12 bundle with gpg and openssl. */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeParseDate } from "./cert-expiry.ts";

// --- Real cert decoders ---
//
// Constraints (never relaxed): secrets NEVER touch argv. Base64/armored payloads are
// decoded to a 0600 temp file under $RUNNER_TEMP (falling back to os.tmpdir()); the PKCS#12
// password flows in only via `openssl ... -passin env:<VAR>`, i.e. through the child's
// environment, never as a command-line argument. The GPG import + list-keys read is
// metadata-only and needs no passphrase at all (see decodeGpgExpiry). Any non-zero exit,
// missing binary, or parse miss returns null — the caller maps that to "indeterminate",
// never a false "expired"/"ok" (plan-review #2/#3).

function releaseTempRoot(): string {
  return process.env["RUNNER_TEMP"] ?? tmpdir();
}

export async function decodeGpgExpiry(
  secretEnv: string,
  _passwordEnv: string,
): Promise<Date | null> {
  const gpgBin = Bun.which("gpg");
  if (gpgBin === null) return null;
  const armoredKey = process.env[secretEnv];
  if (armoredKey === undefined || armoredKey.length === 0) return null;

  const gnupgHome = join(releaseTempRoot(), `nimbus-gnupg-${crypto.randomUUID()}`);
  try {
    mkdirSync(gnupgHome, { recursive: true, mode: 0o700 });
    const env = { ...process.env, GNUPGHOME: gnupgHome };

    // import + list-keys are metadata-only — no passphrase needed; avoids sharing stdin
    // between passphrase and key. Only the armored key is piped on stdin.
    const importProc = Bun.spawn([gpgBin, "--batch", "--import"], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
      env,
    });
    importProc.stdin.write(armoredKey);
    await importProc.stdin.end();
    const importCode = await importProc.exited;
    if (importCode !== 0) return null;

    const listProc = Bun.spawn([gpgBin, "--batch", "--with-colons", "--list-keys"], {
      stdout: "pipe",
      stderr: "ignore",
      env,
    });
    const [listCode, out] = await Promise.all([
      listProc.exited,
      new Response(listProc.stdout).text(),
    ]);
    if (listCode !== 0) return null;

    // Targets the single signing subkey (GPG_SIGNING_SUBKEY): returns the first `sub:`
    // record with a decodable expiration — a documented single-subkey assumption.
    for (const line of out.split("\n")) {
      const fields = line.split(":");
      if (fields[0] !== "sub") continue;
      // gpg --with-colons: type:validity:length:algo:keyid:creation:expiration:... —
      // expiration is field 7 (0-based index 6), a Unix-epoch-seconds value.
      const expiration = fields[6];
      if (expiration === undefined || expiration.length === 0) continue;
      const epochSeconds = Number(expiration);
      if (Number.isNaN(epochSeconds)) continue;
      const date = new Date(epochSeconds * 1000);
      if (Number.isNaN(date.getTime())) continue;
      return date;
    }
    return null;
  } catch {
    return null;
  } finally {
    rmSync(gnupgHome, { recursive: true, force: true });
  }
}

export async function decodePkcs12Expiry(
  secretEnv: string,
  passwordEnv: string,
): Promise<Date | null> {
  const opensslBin = Bun.which("openssl");
  if (opensslBin === null) return null;
  const base64Payload = process.env[secretEnv];
  if (base64Payload === undefined || base64Payload.length === 0) return null;

  const tmp = join(releaseTempRoot(), `nimbus-cert-${crypto.randomUUID()}.p12`);
  try {
    const bytes = Buffer.from(base64Payload, "base64");
    // Pre-create the file at 0600 before any bytes land, so the decoded cert material
    // is never briefly world/group-readable at the umask default.
    writeFileSync(tmp, "", { mode: 0o600 });
    await Bun.write(tmp, bytes);

    // Password never reaches argv: `-passin env:<passwordEnv>` reads it from the
    // child's environment (already inherited — we don't re-inject it).
    const pkcs12Proc = Bun.spawn(
      [
        opensslBin,
        "pkcs12",
        "-in",
        tmp,
        "-passin",
        `env:${passwordEnv}`,
        "-nokeys",
        "-clcerts",
        "-legacy",
      ],
      { stdout: "pipe", stderr: "ignore" },
    );
    const x509Proc = Bun.spawn([opensslBin, "x509", "-enddate", "-noout"], {
      stdin: pkcs12Proc.stdout,
      stdout: "pipe",
      stderr: "ignore",
    });
    const [pkcs12Code, x509Code, out] = await Promise.all([
      pkcs12Proc.exited,
      x509Proc.exited,
      new Response(x509Proc.stdout).text(),
    ]);
    if (pkcs12Code !== 0 || x509Code !== 0) return null;

    const match = /notAfter=(.+)/.exec(out);
    if (match === null) return null;
    return safeParseDate(match[1] ?? "");
  } catch {
    return null;
  } finally {
    rmSync(tmp, { force: true });
  }
}
