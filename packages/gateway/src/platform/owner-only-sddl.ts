/**
 * The pure half of the Windows owner-only key file (`win32-owner-only-file.ts` holds the native
 * calls): the SDDL the file is created with, and the check its read-back must pass.
 */
export function ownerOnlySddl(sid: string): string {
  return `O:${sid}D:P(A;;FA;;;${sid})`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

const WELL_KNOWN_ALIASES: Readonly<Record<string, string>> = {
  "S-1-5-18": "SY",
  "S-1-5-19": "LS",
  "S-1-5-20": "NS",
};

/**
 * The forms Windows may print `sid` in when it converts a descriptor to SDDL: the SID string, or
 * the two-letter alias of a well-known account (LocalSystem `SY`, LocalService `LS`,
 * NetworkService `NS`, and the built-in Administrator `LA` / Guest `LG` by RID 500 / 501).
 */
export function sddlTrusteeForms(sid: string): string[] {
  const forms = [sid];
  const wellKnown = WELL_KNOWN_ALIASES[sid];
  if (wellKnown !== undefined) forms.push(wellKnown);
  if (/^S-1-5-21-\d+-\d+-\d+-500$/.test(sid)) forms.push("LA");
  if (/^S-1-5-21-\d+-\d+-\d+-501$/.test(sid)) forms.push("LG");
  return forms;
}

/**
 * True only for `O:<self>D:P` or `O:<self>D:PAI` followed by exactly one allow ACE with empty ACE
 * flags (so not inherited) and full access (`FA` or `0x1f01ff`) for `<self>`, where `<self>` is
 * `sid` in any form Windows prints it in: owner is self, the DACL is protected, one allow entry
 * for self, no deny entries, nothing else.
 */
export function isOwnerOnlySddl(sddl: string, sid: string): boolean {
  const self = `(?:${sddlTrusteeForms(sid).map(escapeRegExp).join("|")})`;
  return new RegExp(String.raw`^O:${self}D:P(?:AI)?\(A;;(?:FA|0x1f01ff);;;${self}\)$`).test(sddl);
}

/** The owner in SDDL text, in the form Windows prints it (a SID or a two-letter alias). */
export function ownerInSddl(sddl: string): string | undefined {
  return /^O:(S-1-[\d-]+|[A-Z]{2})(?=[GDS]:)/.exec(sddl)?.[1];
}
