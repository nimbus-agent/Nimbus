// The helpers the cost write tests share (AWS, connectors 0.28.0; Azure, 0.29.0): they run a row's
// before-state reader and its reversibility capture the way the runner does.
import { CONNECTOR_WRITE_ROWS } from "../connector-writes/index.ts";
import { REVERSIBILITY_TABLE } from "../connector-writes/reversibility.ts";
import {
  type BeforeStateReader,
  type ConnectorWriteRow,
  pickBeforeReaderArgs,
} from "../connector-writes/types.ts";

export function rowOf(id: string): ConnectorWriteRow {
  const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === id);
  if (r === undefined) throw new Error(`no row ${id}`);
  return r;
}

export function readerOf(id: string): BeforeStateReader {
  const b = rowOf(id).before;
  if (b === undefined) throw new Error(`${id}: no reader`);
  return b;
}

/** What the runner hands the reader: the input cut to its `argKeys`. */
export const picked = (id: string, input: Record<string, unknown>) =>
  pickBeforeReaderArgs(readerOf(id).argKeys, input);

export const readArgs = (id: string, input: Record<string, unknown>) =>
  readerOf(id).args(picked(id, input));

export const shown = (id: string, input: Record<string, unknown>, reply: unknown) =>
  readerOf(id).select(reply, picked(id, input), undefined);

export function capture(id: string, input: Record<string, unknown>, reply: unknown) {
  const entry = REVERSIBILITY_TABLE[id];
  if (entry?.captures === undefined) throw new Error(`${id}: no captures`);
  return entry.captures.pick(reply, picked(id, input), undefined);
}

export function inverse(id: string, input: Record<string, unknown>, reply: unknown) {
  const decl = REVERSIBILITY_TABLE[id]?.decl;
  if (decl?.class !== "reversible") throw new Error(`${id}: not reversible`);
  return decl.invert(input, capture(id, input, reply));
}
