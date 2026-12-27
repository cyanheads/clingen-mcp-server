/** src/tracks/variants/registry-ids.ts — normalize external IDs before Registry disclosure. */

// Chromosome sizes from https://hgdownload.soe.ucsc.edu/goldenPath/hg38/bigZips/hg38.chrom.sizes
const grch38 = new Map<string, number>([
  ['1', 248956422],
  ['2', 242193529],
  ['3', 198295559],
  ['4', 190214555],
  ['5', 181538259],
  ['6', 170805979],
  ['7', 159345973],
  ['8', 145138636],
  ['9', 138394717],
  ['10', 133797422],
  ['11', 135086622],
  ['12', 133275309],
  ['13', 114364328],
  ['14', 107043718],
  ['15', 101991189],
  ['16', 90338345],
  ['17', 83257441],
  ['18', 80373285],
  ['19', 58617616],
  ['20', 64444167],
  ['21', 46709983],
  ['22', 50818468],
  ['X', 156040895],
  ['Y', 57227415],
  ['MT', 16569],
]);

/** The Registry accepts positive dbSNP numbers through unsigned 32-bit maximum. */
export function normalizeRsid(value: string) {
  if (!/^rs\d+$/i.test(value)) return;
  const id = Number(value.slice(2));
  return id > 0 && id <= 0xffffffff ? `rs${id}` : undefined;
}

/** Check both ends of the reference allele. The Registry uses MT, including for chrM. */
export function normalizeGnomad(value: string) {
  const parts = /^(?:chr)?(\d{1,2}|X|Y|MT?)-(\d+)-([ACGT]+)-([ACGT]+)$/i.exec(value);
  if (!parts?.[1] || !parts[3] || !parts[4]) return;
  const chromosome = parts[1].toUpperCase().replace(/^M$/, 'MT');
  const size = grch38.get(chromosome);
  const position = Number(parts[2]);
  const ref = parts[3].toUpperCase();
  const alt = parts[4].toUpperCase();
  if (!size || !position || position + ref.length - 1 > size || ref === alt) return;
  return `${chromosome}-${position}-${ref}-${alt}`;
}
