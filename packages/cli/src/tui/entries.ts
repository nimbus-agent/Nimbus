/** What has been printed to the conversation. Entries are only ever added at the end. */

export interface ModelName {
  readonly name: string;
  /** `undefined` when the gateway did not say where the model runs. */
  readonly isLocal: boolean | undefined;
}

export type TuiEntry =
  | {
      readonly kind: "header";
      readonly version: string | undefined;
      readonly model: ModelName | undefined;
    }
  | { readonly kind: "query"; readonly text: string }
  | {
      readonly kind: "answer";
      readonly text: string;
      /** The code fence open at the start of this block. */
      readonly openFence: string | null;
      readonly first: boolean;
    }
  | { readonly kind: "meta"; readonly text: string }
  | { readonly kind: "listing"; readonly lines: readonly string[] }
  | { readonly kind: "error"; readonly text: string }
  | { readonly kind: "prompt"; readonly label: string; readonly text: string }
  | { readonly kind: "outcome"; readonly text: string };

export function placeOf(model: ModelName): string | undefined {
  if (model.isLocal === undefined) {
    return undefined;
  }
  return model.isLocal ? "on this computer" : "remote";
}
