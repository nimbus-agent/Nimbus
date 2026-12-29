/** Whether `len` bytes from `offset` are all 0: how the system tables write "no address". */
export function isZero(buf: Buffer, offset: number, len: number): boolean {
  for (let i = 0; i < len; i++) if (buf[offset + i] !== 0) return false;
  return true;
}
