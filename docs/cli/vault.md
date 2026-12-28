# Credentials

Store, list and delete secrets, and choose where they are kept on Linux. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## `nimbus vault set <key>`

> **Secrets and the gateway proof (2026-12-02).** `vault set`, `vault get`, `connector auth` and every other command that sends or receives a secret first prove that the process on the socket is your gateway (the per-start key file in the data directory). If the proof fails, the command exits 1 without sending the secret: "Something other than your Nimbus gateway is answering on …" means another program holds the socket name; "its proof key … is missing or unreadable" usually means a gateway started by an older Nimbus is still running, so restart it with `nimbus stop && nimbus start` (otherwise the gateway log says why, on a line starting `ipc proof: unavailable`); "The Nimbus gateway restarted while connecting" means run the command again; "predates the proof" means the gateway on that socket is older than the CLI, so restart it; "could not publish its proof key" means the gateway log has an `ipc proof: unavailable` line saying why; "did not answer the gateway proof within 10 s" means a process holds the socket name but is not answering (no secret was sent); "closed during the proof" means the gateway went away mid-check, so run the command again.

Store a secret in the Vault under the given key. At a terminal the value is read from a hidden prompt; with stdin piped it is read from stdin (one trailing newline is dropped). Every write asks for your approval, so a piped value also needs `NIMBUS_SCRIPT_CONSENT_SOURCE` to answer that prompt. A blank value or a cancelled prompt stores nothing.

```bash
nimbus vault set github.pat                  # prompts for the value (input is hidden)

# Scripted: the consent file answers the approval, so it must exist first
printf '%s\n' '{"approved":true}' > consent.jsonl
printf '%s' "$TOKEN" | NIMBUS_SCRIPT_CONSENT_SOURCE=consent.jsonl nimbus vault set github.pat
```

**Deprecated:** `nimbus vault set <key> <value>` still works, but prints a warning on stderr: a value on the command line is kept in shell history and shown in the process list. The value argument will be removed in a future major release.

---

## `nimbus vault get <key>`

Retrieve and print a Vault secret. Because the value echoes to the terminal, the command first prompts `Secrets echo to this terminal. Continue?` and prints nothing if you decline. With no terminal on stdin (a script, a pipe into it, an agent) nobody can answer that prompt, so the command is refused at once with exit 1 and reads nothing: `nimbus vault get prints a secret and asks before it does, so it needs an interactive terminal; refused without prompting. Run it in a terminal.` Redirecting only its output (`$(nimbus vault get <key>)` typed at a terminal) still works.

```bash
nimbus vault get github.pat
```

On macOS, a key that a different Nimbus build saved and this build cannot read fails with `Vault read failed: the macOS keychain item "<key>" was saved by a different Nimbus build, and this build is not allowed to read it. Store it again to replace it (nimbus vault set <key>, or the sign-in command nimbus doctor names).` instead of printing nothing. The gateway remembers the key until it restarts or you set or delete it through Nimbus, so an item you delete outside Nimbus keeps raising this until the gateway restarts.

---

## `nimbus vault list [prefix]`

List Vault key names (never values). Keys are scoped per connector; all profiles share them. An optional `prefix` filters the listing.

```bash
nimbus vault list
nimbus vault list github          # Only keys starting with "github"
```

The single positional argument is the prefix filter — there is no `--profile` flag (passing one would be read as the prefix and match nothing), and the active profile does not change the list.

---

## `nimbus vault use sealed-file (--key-file <path> [--systemd-credential] | --passphrase) [--start-empty]`

Linux only, for a machine with no keyring. Keeps credentials in one encrypted file, and writes the choice to `nimbus.toml`. Run it with the gateway stopped.

```bash
(umask 077; head -c 32 /dev/urandom | base64 > ~/nimbus.key)
nimbus vault use sealed-file --key-file ~/nimbus.key
```

- `--key-file <path>`: 32 random bytes in base64, in a file only you can access. Not in a Nimbus folder, not under `/etc` or `/usr`, and with no symbolic link in its path ([why](../SECURITY.md#sealed-vault-linux-opt-in)).
- `--systemd-credential`: make the store from that file, but read the key from the systemd credential `nimbus-vault-key` at every start. Only systemd can then start the gateway; `nimbus start` and `nimbus update` say so and leave a running one alone.
- `--passphrase`: no key file. It asks for a passphrase of at least 12 characters twice, and `nimbus start` asks for it at every start. Only a terminal can answer, so the desktop app, an editor or a script cannot start the gateway. `nimbus update` asks before it stops a running gateway, and the new version asks again.
- `--start-empty`: go on although the system keyring holds Nimbus credentials, or cannot be checked. Without it the command stops and points to `nimbus data export`.

The new store starts empty. When one is already there the command only reconnects `nimbus.toml` to it, and never overwrites it. Without the key or passphrase nobody can recover the credentials.

```toml
[vault]                              # nimbus.toml only; a profile cannot set it
backend = "sealed-file"
key_file = "/home/you/nimbus.key"    # or: key_source = "systemd-credential"
                                     # or: key_source = "passphrase"
```

## `nimbus vault change-key [--new-key-file <path>] [--key-file <old path>]`

Changes what opens the sealed vault, and encrypts everything again under a new data key. Run it with the gateway stopped. It does not change the kind of key.

```bash
nimbus vault change-key                                 # passphrase: asks for the old one, then the new one twice
nimbus vault change-key --new-key-file ~/nimbus-2.key   # key file: nimbus.toml then names the new file
nimbus vault change-key --key-file old.key --new-key-file new.key   # systemd: then replace the credential
```

If it is interrupted while changing a key file, run the same command again to finish. It never deletes a key file; the old one still opens old copies of the store.

## `nimbus vault delete <key>`

Delete a specific Vault entry. Use `nimbus connector remove` for full connector cleanup.

```bash
nimbus vault delete github.pat
```
