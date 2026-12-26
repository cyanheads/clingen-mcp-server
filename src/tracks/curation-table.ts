/** @fileoverview Named fields in ClinGen delimited reports. */

import { parseDelimited } from '../shared/delimited.js';

/** Read named columns after the publisher's preamble and separator rows. */
export function* curationTable(text: string, delimiter: ',' | '\t', columns: readonly string[]) {
  let header: string[] | undefined;
  let count = 0;
  for (const row of parseDelimited(text, delimiter, { quoted: delimiter === ',' })) {
    if (!header) {
      if (columns.every((column) => row.includes(column))) {
        if (new Set(row).size !== row.length) throw new Error('Duplicate ClinGen report header');
        header = row;
      }
      continue;
    }
    if (row.every((field) => field === '' || /^\++$/.test(field))) continue;
    if (row.length !== header.length) throw new Error('Invalid ClinGen report row width');
    const fields = new Map(header.map((field, index) => [field, row[index]]));
    count++;
    yield (column: string) => fields.get(column) ?? '';
  }
  if (!count) throw new Error('Missing ClinGen report header or rows');
}
