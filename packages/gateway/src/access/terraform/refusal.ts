/** Why there is no draft, in words for the owner. Fixed text, besides names the owner wrote in the config. */
export class DraftRefusal extends Error {
  override readonly name = "DraftRefusal";
}

export const NOT_UNDERSTOOD =
  "has Terraform this release does not read, so nothing can be drafted from it";
