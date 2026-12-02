/** src/tracks/variants/hgvs.ts — syntax checks at the Allele Registry disclosure boundary. */

const refseq = String.raw`(?:[A-Z]{2}_\d+|[A-Z]{1,6}\d+)\.\d+`;
const lrg = String.raw`LRG_\d+(?:[tp]\d+)?`;
const uniprot = String.raw`(?:[OPQ]\d[A-Z0-9]{3}\d|[A-NR-Z]\d(?:[A-Z][A-Z0-9]{2}\d){1,2})(?:-\d+)?`;
const reference = `(?:${refseq}|${lrg}|${uniprot})`;
const prefix = new RegExp(`^${reference}(?:\\(${reference}\\))?:([cgmnopr])\\.`);

const position = String.raw`(?:[+*-]?\d+(?:[+-](?:\d+|\?))?|\?)`;
const range = `${position}(?:_${position})?`;
const location = `(?:${position}|\\(${range}\\))(?:_(?:${position}|\\(${range}\\)))?`;
const repeat = String.raw`\[(?:\d+|\?|\((?:\d+|\?)_(?:\d+|\?)\))\]`;
const base = '[ACGTURYSWKMBDHVNacgturyswkmbdhvn]';
const sequence = `${base}+`;
const deleted = `(?:${sequence}|\\d+)?`;
const nucleotideEdit = `(?:${location}(?:${base}>${base}|del${deleted}ins${sequence}|ins(?:${sequence}|${repeat}|${range}(?:inv)?)|(?:del|dup)${deleted}|inv|(?:${sequence})?${repeat}|(?:${base})?[=?])|[=?]|0\\??)`;
const amino =
  '(?:Ala|Arg|Asn|Asp|Cys|Gln|Glu|Gly|His|Ile|Leu|Lys|Met|Phe|Pro|Ser|Thr|Trp|Tyr|Val|Sec|Pyl|Asx|Glx|Xaa|Ter|[ACDEFGHIKLMNPQRSTVWYOUXBZ*])';
const residue = `${amino}\\d+`;
const proteinEdit = `(?:${residue}(?:_${residue})?(?:(?:delins|ins)${amino}+|del|dup|(?:${amino})?fs(?:(?:Ter|\\*)?(?:\\d+|\\?))?|(?:${amino})?ext(?:Ter|\\*|-)?(?:\\d+|\\?)|${amino}|[=?]|${repeat})|[=?]|0\\??)`;

function expression(edit: string): RegExp {
  const variant = `(?:${edit}|\\(${edit}\\))`;
  const allele = `\\[${variant}(?:;${variant})*\\]`;
  return new RegExp(`^(?:${variant}(?:\\(;\\)${variant})*|${allele}(?:;${allele})*)$`);
}

const nucleotide = expression(nucleotideEdit);
const protein = expression(proteinEdit);

/** Tests the entire standalone expression before it may be sent as an upstream query parameter. */
export function isRegistryHgvs(value: string): boolean {
  if (/[^\x21-\x7e]/.test(value)) return false;
  const referenceMatch = prefix.exec(value);
  return (
    referenceMatch !== null &&
    (referenceMatch[1] === 'p' ? protein : nucleotide).test(value.slice(referenceMatch[0].length))
  );
}
