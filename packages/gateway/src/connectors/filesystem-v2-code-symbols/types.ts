/** One public declaration. Lines are 1-based. */
export interface CodeSymbol {
  readonly name: string;
  readonly kind: string;
  /** The declaration's own line. */
  readonly line: number;
  /** The first line of the comments and decorators directly above it; `line` when there are none. */
  readonly start: number;
}
