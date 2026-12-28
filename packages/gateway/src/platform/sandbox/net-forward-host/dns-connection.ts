/** A `D` connection: one length-prefixed DNS datagram in, the stub resolver's reply out, then closed. */

import { answerDnsQuery, type DnsNames } from "../net-dns-stub.ts";
import { type Conn, hold, ignore, mergeHeld } from "./connection.ts";
import { Outbox } from "./relay-flow.ts";

const DNS_LENGTH_PREFIX = 2;
const RCODE_MASK = 0x0f;
const RCODE_SERVFAIL = 2;

/** What a `D` connection needs from the host that accepted it. */
export type DnsHooks = {
  names: DnsNames;
  close(conn: Conn): void;
  noteRefusedName(rawName: string, port: number | null, reason: string): void;
};

export function startDns(hooks: DnsHooks, conn: Conn, index: number): void {
  if (index !== 0) {
    hooks.close(conn);
    return;
  }
  conn.onData = (chunk) => {
    hold(conn, chunk);
    readDnsFrame(hooks, conn);
  };
  readDnsFrame(hooks, conn);
}

/** Acts once the whole frame is in. A frame with anything after its datagram is refused. */
function readDnsFrame(hooks: DnsHooks, conn: Conn): void {
  if (conn.dnsLength === null) {
    if (conn.heldBytes < DNS_LENGTH_PREFIX) return;
    const prefix = mergeHeld(conn);
    conn.dnsLength = ((prefix[0] ?? 0) << 8) | (prefix[1] ?? 0);
  }
  const total = DNS_LENGTH_PREFIX + conn.dnsLength;
  if (conn.dnsLength === 0 || conn.heldBytes > total) {
    hooks.close(conn);
    return;
  }
  if (conn.heldBytes === total) answerDns(hooks, conn, mergeHeld(conn).subarray(DNS_LENGTH_PREFIX));
}

function answerDns(hooks: DnsHooks, conn: Conn, datagram: Uint8Array): void {
  conn.onData = ignore;
  conn.onEnd = ignore;
  const { reply, refusedName } = answerDnsQuery(datagram, hooks.names);
  if (reply === null) {
    hooks.close(conn);
    return;
  }
  if (refusedName !== null) noteRefusedDnsName(hooks, refusedName, reply);
  const frame = new Uint8Array(DNS_LENGTH_PREFIX + reply.length);
  new DataView(frame.buffer).setUint16(0, reply.length);
  frame.set(reply, DNS_LENGTH_PREFIX);
  const out = new Outbox(conn.side, ignore, () => hooks.close(conn));
  const closeWhenSent = (): void => {
    if (out.bytes === 0) hooks.close(conn);
  };
  conn.onDrain = () => {
    out.flush();
    closeWhenSent();
  };
  out.send(frame);
  closeWhenSent();
}

function noteRefusedDnsName(hooks: DnsHooks, rawName: string, reply: Uint8Array): void {
  const poolFull = ((reply[3] ?? 0) & RCODE_MASK) === RCODE_SERVFAIL;
  hooks.noteRefusedName(rawName, null, poolFull ? "wildcard pool full" : "undeclared name");
}
