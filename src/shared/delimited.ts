/** src/shared/delimited.ts — record iterator for ClinGen CSV and TSV bulk files. */

/** Yields decoded records; set `quoted: false` for plain TSVs that treat `"` literally. */
export function* parseDelimited(
  text: string,
  delimiter: ',' | '\t',
  options?: { quoted?: boolean },
): Generator<string[], void> {
  const quoted = options?.quoted ?? true;
  let row: string[] = [];
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (pos < text.length) {
    let value: string;
    if (quoted && text[pos] === '"') {
      let start = ++pos;
      const parts: string[] = [];
      for (;;) {
        const end = text.indexOf('"', start);
        if (end < 0) throw new Error('Unterminated quoted field in upstream table');
        parts.push(text.slice(start, end));
        pos = end + 1;
        if (text[pos] !== '"') break;
        parts.push('"');
        start = ++pos;
      }
      value = parts.join('');
    } else {
      const start = pos;
      while (
        pos < text.length &&
        text[pos] !== delimiter &&
        text[pos] !== '\r' &&
        text[pos] !== '\n'
      )
        pos++;
      value = text.slice(start, pos);
    }
    row.push(value);
    if (text[pos] === delimiter) {
      pos++;
      if (pos === text.length) row.push('');
    } else {
      if (pos < text.length && text[pos] !== '\r' && text[pos] !== '\n') {
        throw new Error('Unexpected text following a quoted field in upstream table');
      }
      if (text[pos] === '\r') pos++;
      if (text[pos] === '\n') pos++;
      yield row;
      row = [];
    }
  }
  if (row.length) yield row;
}
