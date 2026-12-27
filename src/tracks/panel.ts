/** src/tracks/panel.ts — match full ClinGen panel names and unambiguous short forms. */
const suffixes = {
  gcep: / (?:gcep|gene curation expert panel)$/,
  vcep: / (?:vcep|variant curation expert panel)$/,
};

function fold(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replaceAll(/[ʼ’‘]/gu, "'")
    .replaceAll(/[\p{Pd}−]/gu, '-')
    .replaceAll(/\s+/gu, ' ');
}

function words(name: string) {
  return name.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/** Resolve within a single track. Similar names are suggestions only, never a selection. */
export function resolvePanel(
  input: string,
  track: keyof typeof suffixes,
  names: readonly string[],
): { name: string; notice?: never } | { name?: never; notice: string } {
  const literal = input.trim().toLowerCase();
  const exact = names.find((name) => name.toLowerCase() === literal);
  if (exact) return { name: exact };
  const short = (name: string) => fold(name).replace(suffixes[track], '');
  const key = short(input);
  const matches = names.filter((name) => short(name) === key);
  if (matches.length === 1 && matches[0]) return { name: matches[0] };
  const wanted = new Set(words(key));
  const similar = names.filter(
    (name) => wanted.size && wanted.isSubsetOf(new Set(words(short(name)))),
  );
  const hint = similar.length
    ? `Similar: ${similar.join(', ')}.`
    : `See clingen_list_reference topic ${track}s.`;
  return { notice: `No unique panel matches ${JSON.stringify(input)}. ${hint}` };
}
