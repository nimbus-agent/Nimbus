# Sharing a session

Publish, forward and verify a redacted, signed copy of a session. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

Hand a colleague a redacted, signed copy of a session. A share leaves the machine only through the share gate (invariant `I27`): known secrets, e-mail addresses, Slack mentions, card numbers, IP addresses and internal host names are redacted, you approve the exact redacted preview (`share.publish`), the copy is signed with a key from the Vault, and a record of it is stored on this machine. A denied approval, or one nobody answers, sends nothing. Another Nimbus on the network can only hand you a share: it cannot list, read, create, approve, forward or prune the ones here. Every `nimbus share` command declares its connection as the CLI, since only the owner's surfaces may start or answer a share. A share you receive is only listed: it is never merged into the index and never run by itself.

## `nimbus share create <session-id>`

```text
nimbus share create <session-id> [--out <file> | --http | --to-peer <peerId>] [--as-recipe] [--redact <text>]... [--expires <dur>]
```

Makes a redacted, signed copy of a session and sends it where you say. The command asks for the approval in its own terminal: it shows where the share goes, what was redacted and the redacted preview (cut at 2,000 characters), and only an explicit yes approves. Run without a terminal, it prints `approve it with: nimbus share approve <id>` and waits, so you can answer from another terminal within the 120 s window. A session with nothing in it is refused before you are asked.

| Flag | Effect |
| --- | --- |
| `--out <file>` | Write the share to `<file>`, relative to the directory you run the command in. A recipe, or a name that ends in `.yaml` or `.yml`, is written as YAML, anything else as JSON. |
| `--http` | Send it to the address in `[share.http_sink]`, the only one `--http` can reach. |
| `--to-peer <peerId>` | Send it to a paired teammate's gateway. |
| `--as-recipe` | Share the session's tool calls with their parameters, in order, instead of the conversation. |
| `--redact <text>` | Redact this exact text as well (repeatable). |
| `--expires <dur>` | The share counts as expired after this time: `30s`, `15m`, `12h`, `7d`, `2w`. Without it, never. A value that cannot be read is refused. |

```bash
nimbus share create sess_ab12cd34 --out ./my-session.json
nimbus share create sess_ab12cd34 --as-recipe --redact "Project Zurich" --expires 7d
```

It prints `Shared: <content hash>`. Without `--out`, `--http` or `--to-peer`, no file is written and nothing is sent: the share is stored on this machine, ready for `nimbus share forward`. When more than one is given, `--out` wins over `--http`, and `--http` over `--to-peer`.

A share that did not arrive is an error, and the command exits with 1. When the peer is not paired or cannot be reached, it prints `Not delivered: <content hash>` and how to send the stored share again. With `--http`, an answer other than a 2xx is reported with its status; a redirect counts as one, because the share goes to the address you set and to no other. An address that does not answer within 30 seconds is an error too.

`--http` needs that address in `nimbus.toml`; the token stays in the Vault, and an address inside your own network is refused:

```toml
[share.http_sink]
url = "https://hooks.example.com/share"
auth_header_name = "authorization"   # optional
auth_vault_key = "share.sink.token"  # optional: the name of the Vault key, never the value
```

## `nimbus share list [--all]`

List your shares, newest first and at most 100: content hash, kind and creation time. Expired ones are left out unless you add `--all`. With none, it prints `No shares.`.

```bash
nimbus share list
nimbus share list --all
```

## `nimbus share prune`

Delete the records of all expired shares and print how many there were.

```bash
nimbus share prune
```

## `nimbus share pubkey`

Print this gateway's share-signing public key (Ed25519, base64), so people who receive a share can check that it is yours.

```bash
nimbus share pubkey
```

## `nimbus share approve <request-id>` / `nimbus share reject <request-id>`

Answer a waiting `share.publish` approval. `share create` and `share forward` answer their own, so these are for a share raised without a terminal; the command that raised it prints the id.

```bash
nimbus share approve req_abc123
nimbus share reject req_abc123
```

## `nimbus share forward <contentHash> --to-peer <peerId>`

Send a stored share, your own or one you received, on to a teammate's gateway, after your `share.publish` approval. The copy inside and its first signature stay byte for byte the same; a gateway that did not write the share adds its own signed hop.

```bash
nimbus share forward 5f0c…e21a --to-peer peer:0123456789abcdef
```

It prints `delivered <contentHash>` when the peer took it. When no address is known for the recipient (a gateway that paired with yours but not yours with it, or one you name by its base64 public key before pairing), it prints `queued <contentHash>`, and the share is sent when you run `nimbus team pair` with that gateway. Nothing is queued for a paired gateway that is switched off: the command fails, and you run it again. A content hash that is not stored here and a peer id that is not paired are refused before you are asked.

## `nimbus share inbox [--all]`

List the shares other gateways sent you, newest first: who wrote it and how many hops away, the content hash and the kind. Without `--all`, the newest 200. With none, it prints `No received shares.`.

```text
forwarded from alice, 2 hops away  5f0c…e21a  transcript
from bob (direct)                  9b7d…04c3  recipe
```

## `nimbus verify-share <file|url> [--replay] [--allow-unsigned]`

Check a share file or address: is the signature valid, does the content match its hash, and has it expired.

```bash
nimbus verify-share ./share.json
nimbus verify-share https://example.com/share.json --replay
```

It prints `signature: VALID` or `INVALID`, with `(expired)` after an expired one, and exits with 1 when a check fails.

An address is read within 30 seconds, with at most five redirects and up to 64 MiB. Every redirect is checked like the first address: one inside your own network is refused.

With `--replay`, it also runs the session's reading steps again on your own connectors, and prints one line per step and a summary. A step is `match` (it works, as recorded), `diverged` (it had failed and works now), `error` (it fails now) or `missing-connector` (you do not have that service). Only success and failure are compared, never the answers.

**Replay refuses a share it cannot verify.** A share file is untrusted input: replay runs the tool calls it names against your live, signed-in connectors. So if the signature, the content hash or the expiry check fails, `--replay` stops before any request and exits with 1. `--allow-unsigned` overrides that, and should be used only for a share you made yourself.

Three more limits, all reported. Only tools whose id ends in a known reading verb are run; anything else, and any tool of an MCP server you added yourself, is `skipped-non-read`. A step whose parameters do not have the shape of a tool call is `skipped-invalid-params`. At most 256 steps run per replay; the rest is counted as "further step(s) were NOT executed".

## What the egress ledger records

Every request of these commands has a line in the egress ledger before it is made (`nimbus egress`, invariant `I29`):

| Method | Written before | The line holds |
| --- | --- | --- |
| `share.http.send` | the share goes to the address in `[share.http_sink]` | the host, the content hash, the kind and the size |
| `share.http.read` | `verify-share` contacts an address, and again for each redirect | the host |
| `share.replay.step` | a step runs on one of your connectors with `--replay` | the connector, the tool and the content hash |

No line holds a path, a token, a step's parameters or any content. When a line cannot be written, the request is not made: the command fails with `ERR_SHARE_NOT_LEDGERED` and says what did not happen, and a replay stops there. A share that was already approved and signed is still stored on this machine.

A line says that a request was about to be made, not that the share arrived. Two things have no line: a step on a connector that reads only this machine, such as Obsidian, because nothing leaves; and a share handed to a teammate's gateway, which `nimbus prove` names as not observed (`peer`).
